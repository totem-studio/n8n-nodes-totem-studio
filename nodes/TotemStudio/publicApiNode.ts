import type {
	IDataObject,
	IExecuteFunctions,
	ILoadOptionsFunctions,
	INodeExecutionData,
	INodeProperties,
} from 'n8n-workflow';
import { NodeOperationError } from 'n8n-workflow';
import { cleanString, shouldContinueOnError, composeContactAtMs, isAgentToolExecution } from './publicApiUtils';
import {
	buildTotemStudioV2ErrorResult,
	executeTotemStudioV2Operation,
	getTotemStudioV2Identity,
	TOTEM_STUDIO_V2_CREDENTIAL,
	TotemStudioV2ClientError,
	totemStudioV2ErrorCause,
	validResourceEtag,
	validCustomValuesEtag,
	validPublicId,
	type TotemStudioV2Identity,
} from './totemStudioV2Client';
import {
	resolveTotemStudioV2Operation,
	TOTEM_STUDIO_V2_OPERATIONS,
} from './totemStudioV2Operations';
import { preparePublicApiWrite, preflightPublicApiWrite, publicApiFields } from './publicApiWriteContext';
import { INHERIT_TOTEM_EXECUTION_CONTEXT } from './runtimeExecutionContext';
import { resolvePublicApiExecutionContext } from './publicApiExecutionContext';
import { bookingSelection, isHostedChatBookingTool, needsBookingReconciliation, reconcileSelectedBooking } from './publicChatBooking';
import { waitForPublicApiOperation, type PublicApiOperationObservation } from './publicApiOperationWait';
import { chatBookingSelectionFields, DECISION_REQUEST_ATTACHMENT_TYPES, validBookingActionEtag, validBusinessRequest, validSourceEtag } from './publicApiBusiness';
import { resolvePreparedVisitorResponse, formatPreparedVisitorResponse, PreparedVisitorResponseError, type PublicVisitorResponse } from './publicPreparedResponse';

type Show = Record<string, Array<string | number | boolean>>;
interface PublicApiNodeOptions {
	prefix?: string;
	show?: Show;
	credentialType?: string;
	resource?: string;
}

/** Agent placeholder texts of published canonical Chat graphs: Chat55+ (required string) and Chat53/54 (spread 'json'). */
const STRING_FIELDS_PLACEHOLDER = "$fromAI('Fields', \"Required: a string containing exactly one JSON object matching this public request schema.";
const HISTORICAL_FIELDS_PLACEHOLDER = "...$fromAI('Fields', \"One JSON object matching this actual public request schema.";
const CHAT_LEAD_REGISTRATION_FIELDS = { origin: 'inbound', response_view: 'source' };
const CHAT_LEAD_FLAT_KEYS = [
	'name', 'surname', 'phone', 'email', 'company', 'website', 'board', 'stage', 'tags', 'priority',
	'estimated_value', 'assignees', 'external_id', 'validate_only', 'consent',
];
const HUMAN_CALLBACK_GUIDANCE =
	' For a human callback, use Notify Team if available. Report the handoff from its own receipt and confirm a booking only with a booking receipt.';

/**
 * Cebrià, 2026-12: a turn that began without a linked lead registered the
 * person with New Lead and then added a note with no Lead_ID, which was refused
 * here before any request. A hosted execution can act only on its own source
 * lead, so the lead it registered itself is the one valid target. Tool output
 * is not readable from a later tool's expression, so the node keeps it in the
 * execution's own flow context, bound to the signed execution that created it.
 */
const REGISTERED_SOURCE_LEAD = 'totemRegisteredSourceLead';
const REGISTERED_LEAD_ACTIONS = new Set(['update', 'archive', 'addNote']);
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
type ExecutionAuthority = NonNullable<ReturnType<typeof resolvePublicApiExecutionContext>>;
function flowContext(context: IExecuteFunctions): Record<string, unknown> | undefined {
	return typeof context.getContext === 'function' ? context.getContext('flow') as Record<string, unknown> : undefined;
}
function rememberRegisteredSourceLead(context: IExecuteFunctions, authority: ExecutionAuthority, data: IDataObject): void {
	const lead = data.lead;
	if (data.object !== 'lead_source_mutation' || data.registered_lead_linked === false || !object(lead) || !validPublicId(lead.id, 'lead')) return;
	const flow = flowContext(context);
	if (flow) flow[REGISTERED_SOURCE_LEAD] = { version: 1, principalId: authority.principalId, apiTeamId: authority.apiTeamId,
		executionId: authority.executionId, leadId: lead.id };
}
/**
 * Manilva, 2026-12: an Agent copying a 69-character stage id truncated it and
 * then changed one character. A hosted update may name the destination stage
 * exactly instead; this reads the lead's current destinations (its board's
 * stages and any permitted routing destination) and sends the one opaque id
 * whose name matches, ignoring case and spacing. The API still decides
 * whether that move is allowed. No match, or two, sends nothing.
 */
async function stageNamedExactly(context: IExecuteFunctions, input: { identity: TotemStudioV2Identity; authority: ExecutionAuthority;
	leadId: string; name: string }, credentialType?: string): Promise<string> {
	const comparable = (value: string) => value.normalize('NFC').trim().replace(/\s+/gu, ' ').toLowerCase();
	const wanted = comparable(input.name);
	const current = await executeTotemStudioV2Operation(context, { resource: 'crm', operation: 'context', identity: input.identity,
		team: input.authority.apiTeamId, executionAuthority: input.authority, body: { lead_id: input.leadId } }, credentialType);
	const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
	const pipeline = object(current.data.pipeline) ? current.data.pipeline : {};
	const destinations = [...list(object(pipeline.board) ? pipeline.board.stages : undefined),
		...list(object(pipeline.routing) ? pipeline.routing.boards : undefined).flatMap(board => object(board) ? list(board.stages) : [])];
	const matches = new Set(destinations.flatMap(stage => object(stage) && validPublicId(stage.id, 'stg') && typeof stage.name === 'string'
		&& wanted && comparable(stage.name) === wanted ? [stage.id] : []));
	if (matches.size !== 1) throw new TotemStudioV2ClientError('stage_not_found', undefined, true);
	return [...matches][0]!;
}
function registeredSourceLead(context: IExecuteFunctions, authority: ExecutionAuthority | undefined): string {
	// Only a hosted execution has one source lead; an integration names its own.
	if (!authority) throw new TotemStudioV2ClientError('invalid_request', 400);
	const saved = flowContext(context)?.[REGISTERED_SOURCE_LEAD];
	if (!object(saved) || saved.version !== 1 || saved.principalId !== authority.principalId || saved.apiTeamId !== authority.apiTeamId
		|| saved.executionId !== authority.executionId || !validPublicId(saved.leadId, 'lead'))
		throw new TotemStudioV2ClientError('lead_not_registered', undefined, true);
	return saved.leadId;
}

/**
 * Names under which an Agent has carried, or plausibly carries, the single
 * declared Fields object (observed: fields, body, string, Data). Only a value
 * that is itself one JSON object counts; the API still validates every field.
 */
const FIELDS_ALIASES = [
	'fields', 'FIELDS', 'Data', 'data', 'body', 'Body', 'payload', 'Payload', 'params', 'Params', 'parameters',
	'input', 'Input', 'json', 'JSON', 'request', 'Request', 'patch', 'Patch', 'changes', 'Changes', 'update', 'Update',
	// n8n refuses reserved $fromAI keys such as `arguments`.
	'args', 'values', 'properties', 'object', 'string',
];

/**
 * The Agent's values for these $fromAI keys. A key a future n8n release
 * reserves reads as absent instead of failing the whole tool call.
 */
function agentArguments(context: IExecuteFunctions, index: number, names: string[]): unknown[] {
	const read = (keys: string[]) => context.evaluateExpression(`{{ [${keys.map(key => `$fromAI('${key}')`).join(', ')}] }}`, index) as unknown[];
	try {
		return read(names);
	} catch {
		return names.map(name => {
			try { return read([name])[0]; } catch { return undefined; }
		});
	}
}

interface PublicApiFieldsState {
	fieldsArgumentMissing?: boolean;
	canonicalChatLeadRegistration?: boolean;
	/** The body came from a published Agent tool that declares Fields. */
	agentFields?: boolean;
}

/**
 * The workflow-fixed fields merged after the Agent's Fields by one of the three
 * published template shapes, or undefined for any other expression.
 */
function fieldsTemplateFixed(expression: string): IDataObject | undefined {
	if ((expression.match(/\$fromAI\(/gu) ?? []).length !== 1) return undefined;
	if (expression.startsWith(`={{ ${STRING_FIELDS_PLACEHOLDER}`) && expression.endsWith("'string') }}")) return {};
	const shapes: Array<[string, string]> = [
		[`={{ JSON.stringify(({ ${HISTORICAL_FIELDS_PLACEHOLDER}`, ' })) }}'],
		[`={{ (() => { const fields = JSON.parse(${STRING_FIELDS_PLACEHOLDER}`, ' }); })() }}'],
	];
	for (const [head, tail] of shapes) {
		if (!expression.startsWith(head) || !expression.endsWith(tail)) continue;
		const start = expression.lastIndexOf('...');
		const fixed = start < head.length ? undefined : jsonObjectArgument(expression.slice(start + 3, -tail.length));
		return fixed;
	}
	return undefined;
}

/** One JSON object carried as an object or as a JSON string, or undefined. */
function jsonObjectArgument(value: unknown): IDataObject | undefined {
	let parsed = value;
	if (typeof value === 'string') {
		try { parsed = JSON.parse(value); } catch { return undefined; }
	}
	return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as IDataObject : undefined;
}

function isCanonicalChatLeadRegistration(expression: string, resource: string, operation: string): boolean {
	if (resource !== 'lead' || operation !== 'upsert') return false;
	const fixed = JSON.stringify(CHAT_LEAD_REGISTRATION_FIELDS);
	return (expression.startsWith(`={{ JSON.stringify(({ ${HISTORICAL_FIELDS_PLACEHOLDER}`)
		&& expression.endsWith(`...${fixed} })) }}`))
		|| (expression.startsWith(`={{ (() => { const fields = JSON.parse(${STRING_FIELDS_PLACEHOLDER}`)
			&& expression.endsWith(`...${fixed} }); })() }}`));
}

/** Input fields the Agent may emit flat instead of inside Fields, per published operation. */
function flatFieldKeys(resource: string, operation: string): string[] {
	if (resource === 'booking' && operation === 'forLead') return [...chatBookingSelectionFields, 'lead_id', 'from_at', 'to_at'];
	if (resource === 'booking' && operation === 'availability')
		return ['service_slug', 'option_label', 'lead_id', 'service_id', 'option', 'from_at', 'to_at', 'additional_services', 'party_size', 'resource_units', 'booking_page'];
	// The booking writes that follow availability in the same turn. The Agent
	// that flattened availability flattens these too; the API still validates
	// the offer, ownership and current execution, and idempotency still applies.
	if (resource === 'booking' && operation === 'create') return ['service_slug', 'starts_at_business', 'option_label', 'additional_services', 'party_size', 'resource_units', 'booking_page', 'lead_id', 'offer', 'customer_name', 'notes', 'payment_reference'];
	if (resource === 'booking' && operation === 'reschedule') return ['starts_at'];
	if (resource === 'bookingService' && operation === 'options') return ['query', 'limit', 'cursor'];
	if (resource === 'library' && operation === 'list') return ['query', 'type', 'language', 'limit', 'cursor'];
	if (resource === 'library' && operation === 'get') return ['reference'];
	if (resource === 'library' && operation === 'send') return ['reference', 'expected_revision', 'conversation_id', 'caption'];
	// CRM writes: an opt-out, correction or stage move sent flat must still land.
	if (resource === 'lead' && operation === 'update')
		return ['name', 'surname', 'phone', 'email', 'company', 'website', 'board', 'stage', 'tags', 'priority', 'estimated_value',
			'assignees', 'status', 'follow_up_preference', 'date_of_birth', 'external_id', 'do_not_contact', 'email_opt_out'];
	if (resource === 'lead' && operation === 'archive') return ['reason', 'detail'];
	if (resource === 'task' && operation === 'create')
		return ['title', 'body_markdown', 'priority', 'start_at', 'due_at', 'assigned_to_ids', 'owner_id', 'lead_id', 'tags', 'reminders'];
	if (resource === 'referral' && operation === 'create') return ['name', 'phone', 'note', 'tags', 'consent', 'lead_id'];
	if (resource === 'crm' && operation === 'handoff') return ['lead_id', 'office', 'board_id', 'summary', 'name', 'phone', 'email'];
	if (resource === 'bookingPayment' && operation === 'get') return ['lead_id', 'reference'];
	if (resource === 'bookingPayment' && operation === 'sendLink') return ['lead_id', 'reference', 'consent_confirmed'];
	if (resource === 'catalog' && operation === 'search') return ['catalog', 'query', 'requested_start', 'party_size'];
	if (resource === 'catalog' && operation === 'send') return ['catalog', 'variants', 'expected_revision', 'conversation_id', 'body_text'];
	return [];
}

function editableChatLeadFields(fields: IDataObject): IDataObject {
	if (!Array.isArray(fields.tags)) return fields;
	const tags = fields.tags.filter(tag => typeof tag !== 'string' || !['lead', 'booking'].includes(tag.trim().toLowerCase()));
	if (tags.length === fields.tags.length) return fields;
	if (tags.length) return { ...fields, tags };
	// An explicit empty array can clear editable tags. A model copying only
	// system-managed tags supplies no editable tag intent.
	const patch = { ...fields };
	delete patch.tags;
	if (!Object.keys(patch).length) throw new TotemStudioV2ClientError('tool_arguments_missing', undefined, true);
	return patch;
}

function readPublicApiFields(
	context: IExecuteFunctions, index: number, name: string, resource: string, operation: string, read: () => unknown,
	state: PublicApiFieldsState,
): IDataObject {
	const node = context.getNode();
	const expression = node.parameters?.[name];
	const stringFields = typeof expression === 'string' && expression.includes(STRING_FIELDS_PLACEHOLDER);
	const historicalFields = typeof expression === 'string' && expression.includes(HISTORICAL_FIELDS_PLACEHOLDER);
	// Published Chat graphs declare Fields. Read only actual Agent placeholders,
	// never merged workflow input.
	if (isAgentToolExecution(context) && (stringFields || historicalFields)) {
		state.agentFields = true;
		state.canonicalChatLeadRegistration = isCanonicalChatLeadRegistration(expression, resource, operation);
		const fixed = fieldsTemplateFixed(expression);
		const registration = state.canonicalChatLeadRegistration
			|| operation === 'upsert' && expression.startsWith("={{ (() => { const fields = JSON.parse($fromAI('Fields',");
		const editable = (body: IDataObject) => resource === 'lead' && operation === 'update' ? editableChatLeadFields(body) : body;
		// Exactly the body the published template builds, from whatever form the
		// Agent used for its one JSON object.
		const finish = (fields: IDataObject) =>
			editable({ ...fields, ...(fixed ?? {}), ...(registration ? CHAT_LEAD_REGISTRATION_FIELDS : {}) });
		const [canonical, ...aliasValues] = agentArguments(context, index, ['Fields', ...FIELDS_ALIASES]);
		if (canonical !== undefined && canonical !== null) {
			// An unrecognized template keeps its own evaluation.
			if (fixed === undefined) return editable(publicApiFields(read(), node));
			// Chat53/54 declare an object and Chat55+ a JSON string; providers deliver
			// either. A spread string or a parsed object must never reach the API.
			const fields = jsonObjectArgument(canonical);
			if (!fields) throw new TotemStudioV2ClientError('tool_arguments_missing', undefined, true);
			return finish(fields);
		}
		// Totem Studio ES, 2026-11-29: a Chat53/54 Agent sent an opt-out as
		// { Data: { do_not_contact: true } }; the spread of the missing Fields sent {}.
		const aliases = aliasValues.map(jsonObjectArgument).filter((value): value is IDataObject => value !== undefined);
		if (new Set(aliases.map(value => JSON.stringify(value))).size > 1) throw new TotemStudioV2ClientError('invalid_request', 400);
		if (aliases.length) return finish(aliases[0]);
		// The Agent also emits flat arguments. Read only this operation's input
		// fields from the tool invocation. The API still validates values,
		// current execution and ownership.
		const flatKeys = state.canonicalChatLeadRegistration ? CHAT_LEAD_FLAT_KEYS : flatFieldKeys(resource, operation);
		if (flatKeys.length) {
			const flat = context.evaluateExpression(
				`{{ ({ ${flatKeys.map(key => `${key}: $fromAI('${key}')`).join(', ')} }) }}`, index,
			) as IDataObject;
			const fields = Object.fromEntries(Object.entries(flat).filter(([, value]) => value !== undefined));
			if (state.canonicalChatLeadRegistration) {
				// Historical spreads silently sent only inbound/source when the Agent flattened Fields.
				const hasContact = [fields.name, fields.phone, fields.email, fields.external_id]
					.some(value => typeof value === 'string' && value.trim().length > 0);
				if (!hasContact) throw new TotemStudioV2ClientError('tool_arguments_missing', undefined, true);
				return { ...fields, ...CHAT_LEAD_REGISTRATION_FIELDS };
			}
			if (Object.keys(fields).length) return finish(fields);
		}
		// Chat55+ requires Fields, so its absence is never a valid empty body.
		if (stringFields) throw new TotemStudioV2ClientError('tool_arguments_missing', undefined, true);
		// Chat53/54 spreads a missing Fields into {}; the write and business
		// contracts below tell an intentional empty body from a lost one.
		state.fieldsArgumentMissing = true;
		return editable(publicApiFields(read(), node));
	}
	return publicApiFields(read(), node);
}

const RESOURCES = [
	{ name: 'Assistant', value: 'assistant' },
	{ name: 'Attachment', value: 'attachment' },
	{ name: 'Board', value: 'board' },
	{ name: 'Booking', value: 'booking' },
	{ name: 'Booking Payment', value: 'bookingPayment' },
	{ name: 'Booking Service', value: 'bookingService' },
	{ name: 'Call', value: 'call' },
	{ name: 'Catalog', value: 'catalog' },
	{ name: 'Connection', value: 'connection' },
	{ name: 'Conversation', value: 'conversation' },
	{ name: 'CRM', value: 'crm' },
	{ name: 'Decision Request', value: 'decisionRequest' },
	{ name: 'Knowledge', value: 'knowledge' },
	{ name: 'Lead', value: 'lead' },
	{ name: 'Library', value: 'library' },
	{ name: 'Member', value: 'member' },
	{ name: 'Message', value: 'message' },
	{ name: 'Notification', value: 'notification' },
	{ name: 'Operation', value: 'operation' },
	{ name: 'Quote', value: 'quote' },
	{ name: 'Referral', value: 'referral' },
	{ name: 'Sync', value: 'sync' },
	{ name: 'Task', value: 'task' },
	{ name: 'Team', value: 'team' },
];

/** At most this many files may come from binary properties, as the API accepts in total. */
const DECISION_ATTACHMENT_LIMIT = 5;

/**
 * Input binary properties become inline `attachments`: the file's own name and
 * MIME type, base64-encoded. Refused before any request when a property is
 * missing, its type is not one the API accepts, or the files would exceed the
 * limit; the API's 128 KiB body limit is checked with the rest of the body.
 */
async function decisionAttachmentsFromBinary(context: IExecuteFunctions, index: number, value: unknown, body: IDataObject): Promise<IDataObject> {
	if (value === undefined || value === '') return body;
	if (typeof value !== 'string') throw new TotemStudioV2ClientError('invalid_request', 400);
	const names = value.split(',').map(name => name.trim()).filter(Boolean);
	const existing = Array.isArray(body.attachments) ? body.attachments : body.attachments === undefined ? [] : undefined;
	if (!existing || new Set(names).size !== names.length || existing.length + names.length > DECISION_ATTACHMENT_LIMIT
		|| names.some(name => !/^[A-Za-z0-9_.-]{1,64}$/u.test(name))) throw new TotemStudioV2ClientError('invalid_request', 400);
	const files: IDataObject[] = [];
	for (const name of names) {
		let binary: { mimeType?: string; fileName?: string } | undefined;
		try { binary = context.helpers.assertBinaryData(index, name); } catch { binary = undefined; }
		if (!binary) throw new TotemStudioV2ClientError('invalid_request', 400);
		const mimeType = String(binary.mimeType ?? '').split(';')[0]!.trim().toLowerCase();
		if (!(DECISION_REQUEST_ATTACHMENT_TYPES as readonly string[]).includes(mimeType)) throw new TotemStudioV2ClientError('invalid_request', 400);
		const content = await context.helpers.getBinaryDataBuffer(index, name);
		if (!content.length) throw new TotemStudioV2ClientError('invalid_request', 400);
		files.push({ name: cleanString(binary.fileName ?? '').slice(0, 120) || name, content_type: mimeType, content_base64: content.toString('base64') });
	}
	return { ...body, attachments: [...existing as IDataObject[], ...files] };
}

function parameterName(name: string, prefix = ''): string {
	return prefix ? prefix + name.charAt(0).toUpperCase() + name.slice(1) : name;
}

export function createTotemPublicApiProperties(
	options: PublicApiNodeOptions = {},
): INodeProperties[] {
	const name = (value: string) => parameterName(value, options.prefix);
	const visible = (show: Show = {}) => ({
		show: {
			...options.show,
			...Object.fromEntries(Object.entries(show).map(([key, values]) => [name(key), values])),
		},
	});
	const paged = ['list', 'activities', 'notes', 'changes'];
	const writes = TOTEM_STUDIO_V2_OPERATIONS.filter(item => item.kind === 'mutation').map(item => item.operation);
	return [
		...(!options.prefix ? [
			{ displayName: 'Tool Description', name: 'descriptionType', type: 'options', noDataExpression: true, default: 'manual',
				options: [{ name: 'Set Automatically', value: 'auto' }, { name: 'Set Manually', value: 'manual' }] },
			{ displayName: 'Description', name: 'toolDescription', type: 'string', default: '', displayOptions: { show: { descriptionType: ['manual'] } } },
		] satisfies INodeProperties[] : []),
		{ displayName: 'Automation Write Context', name: name('automationWriteContext'), type: 'hidden', default: INHERIT_TOTEM_EXECUTION_CONTEXT },
		{
			displayName:
				'Uses a key from Settings → Developers. CRM writes require crm:write; notes and custom values require their separate explicit content grants. Custom values have independent read/write scopes and ETags. Task, notification and decision request actions require tasks:write, notifications:write and decisions:write respectively, and return an operation whose status can be read separately. Reads return one API page.',
			name: name('publicApiNotice'),
			type: 'notice',
			default: '',
			displayOptions: visible(),
		},
		{
			displayName: 'Resource',
			name: name('resource'),
			type: 'options',
			noDataExpression: true,
			options: RESOURCES,
			default: 'connection',
			displayOptions: visible(),
		},
		...RESOURCES.map((resource): INodeProperties => {
			const field: INodeProperties = {
				displayName: 'Operation',
				name: name('operation'),
				type: 'options',
				noDataExpression: true,
				options: TOTEM_STUDIO_V2_OPERATIONS.filter(
					(registration) => registration.resource === resource.value,
				)
					.map((registration) => ({
						name: registration.name,
						value: registration.operation,
						action: registration.name + ' ' + resource.name.toLowerCase(),
					}))
					.sort((a, b) => a.name.localeCompare(b.name)),
				default: '',
				displayOptions: visible({ resource: [resource.value] }),
			};
			field.default =
				resource.value === 'connection'
					? 'whoAmI'
					: resource.value === 'sync'
						? 'changes'
						: resource.value === 'lead'
							? 'findByPhone'
							: ({ assistant: 'options', quote: 'recordOutcome', knowledge: 'search', task: 'create', decisionRequest: 'create', operation: 'get', attachment: 'resolve', bookingPayment: 'get', catalog: 'search', crm: 'context', referral: 'create', message: 'send' } as Record<string, string>)[resource.value] ?? 'list';
			return field;
		}),
		...RESOURCES.flatMap(resource => {
			const operations = TOTEM_STUDIO_V2_OPERATIONS.filter(item => item.resource === resource.value && item.team).map(item => item.operation);
			return operations.length ? [{
			displayName: 'Workspace Name or ID', name: name('teamId'), type: 'options',
			typeOptions: { loadOptionsMethod: 'getFamilyWorkspaces' }, required: true, default: '',
			description: 'Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>',
			displayOptions: visible({ resource: [resource.value], operation: operations }),
			} satisfies INodeProperties] : [];
		}),
		{
			displayName: 'Query', name: name('knowledgeQuery'), type: 'string', required: true, default: '',
			typeOptions: { rows: 3 },
			description: 'Question for the selected team\'s indexed knowledge, up to 1,000 characters. Requires a separate knowledge-content grant.',
			displayOptions: visible({ resource: ['knowledge'], operation: ['search'] }),
		},
		{
			displayName: 'Maximum Results', name: name('maxResults'), type: 'number', default: 4,
			typeOptions: { minValue: 1, maxValue: 8 },
			description: 'Maximum matching passages to return',
			displayOptions: visible({ resource: ['knowledge'], operation: ['search'] }),
		},
		...RESOURCES.flatMap(resource => {
			const operations = TOTEM_STUDIO_V2_OPERATIONS.filter(item => item.resource === resource.value && item.idPrefix).map(item => item.operation);
			return operations.length ? [{
			displayName: 'Record ID',
			name: name('recordId'),
			type: 'string',
			required: true,
			default: '',
			description: 'Public API ID of the record, such as lead_…, task_… or op_…',
			displayOptions: visible({ resource: [resource.value], operation: operations }),
			} satisfies INodeProperties] : [];
		}),
		{
			displayName: 'Note ID', name: name('noteId'), type: 'string', required: true, default: '',
			description: 'Opaque note_… ID belonging to the selected lead',
			displayOptions: visible({ resource: ['lead'], operation: ['updateNote', 'deleteNote'] }),
		},
		{
			displayName: 'Fields (JSON)', name: name('fields'), type: 'json', required: true, default: '{}',
			description: 'API request fields. Create or Resolve requires origin (import or inbound). Notes require body; archive requires reason. See the Totem API reference.',
			displayOptions: visible({ resource: ['lead'], operation: writes.filter(value => value !== 'deleteNote') }),
		},
		{
			displayName: 'Fields (JSON)', name: name('fields'), type: 'json', required: true,
			default: '{"title":"Follow up"}',
			description: 'Task fields from the API reference. A title is required. Lead and member references use public API IDs; times use UTC ISO strings.',
			displayOptions: visible({ resource: ['task'], operation: ['create'] }),
		},
		{
			displayName: 'Fields (JSON)', name: name('fields'), type: 'json', required: true,
			default: '{"note":"Please review this request"}',
			description: 'Business notification fields from the API reference. A note is required. Source identity and recipients are controlled by Totem.',
			displayOptions: visible({ resource: ['notification'], operation: ['create'] }),
		},
		{
			displayName: 'Fields (JSON)', name: name('fields'), type: 'json', required: true,
			default: '{"preset":"approval","type_name":"Quote","title":"Approve the quote","fields":[{"key":"total","label":"Total (EUR)","value":"0","kind":"money","editable":true}]}',
			description: 'Decision request fields from the API reference. A title is required. Use type_id for a type configured in Totem, or preset (approval or assignment) without one. Values in fields, message and metadata accept expressions; member and lead references use public API IDs.',
			displayOptions: visible({ resource: ['decisionRequest'], operation: ['create'] }),
		},
		{
			displayName: 'Attachments From Binary', name: name('attachmentBinaryProperties'), type: 'string', default: '',
			placeholder: 'data',
			description: 'Comma-separated input binary properties to attach as files: PDF, PNG, JPEG, WEBP, text or CSV, up to five together with any attachments in Fields. The whole request is limited to 128 KiB, so about 90 KB of files in practice.',
			displayOptions: visible({ resource: ['decisionRequest'], operation: ['create'] }),
		},
		{
			displayName: 'If-Match', name: name('ifMatch'), type: 'string', required: true, default: '',
			description: 'Current strong ETag including quotes. Source lead/note reads use lrs1_/lns1_; inventory reads use their record version. Custom values require lcv_. Read and review before making a new attempt after a conflict.',
			displayOptions: visible({ resource: ['lead'], operation: ['update', 'archive', 'updateNote', 'deleteNote', 'updateCustomValues'] }),
		},
		{
			displayName: 'If-Match', name: name('ifMatch'), type: 'string', required: true, default: '',
			description: 'The current quoted bka_ ETag from Inspect for Management. An inventory version cannot authorize this action.',
			displayOptions: visible({ resource: ['booking'], operation: ['cancel', 'reschedule'] }),
		},
		{ displayName: 'Source ETag (Optional)', name: name('ifMatch'), type: 'string', default: '',
			description: 'Current source lead ETag from CRM context. A stale review is refused; leave empty for a genuinely new contact.',
			displayOptions: visible({ resource: ['crm'], operation: ['scheduleContact'] }) },
		{ displayName: 'Schedule Time', name: name('scheduleTimeMode'), type: 'options', noDataExpression: true, default: 'iso',
			options: [{ name: 'ISO Timestamp in Fields', value: 'iso' }, { name: 'Local Date and Time', value: 'local' }],
			description: 'Local mode uses the same IANA timezone resolver as existing scheduled-contact workflows and rejects DST gaps or repeated times. Leave contact_at out of Fields in local mode.',
			displayOptions: visible({ resource: ['crm'], operation: ['scheduleContact'] }) },
		...['year', 'month', 'day', 'hour', 'minute'].map((part): INodeProperties => ({
			displayName: `Contact ${part.charAt(0).toUpperCase() + part.slice(1)}`, name: name(`contact${part.charAt(0).toUpperCase() + part.slice(1)}`), type: 'number', default: 0, required: true,
			displayOptions: visible({ resource: ['crm'], operation: ['scheduleContact'], scheduleTimeMode: ['local'] }),
		})),
		{ displayName: 'Contact Timezone', name: name('contactTimezone'), type: 'string', default: 'Europe/Madrid', required: true,
			description: 'IANA timezone for the promised local date, such as Europe/Madrid or Atlantic/Canary. Never an offset or a guessed UTC conversion.',
			displayOptions: visible({ resource: ['crm'], operation: ['scheduleContact'], scheduleTimeMode: ['local'] }) },
		...RESOURCES.filter(resource => !['lead', 'task', 'notification', 'decisionRequest'].includes(resource.value)).flatMap(resource => {
			const operations = TOTEM_STUDIO_V2_OPERATIONS.filter(item => item.resource === resource.value && item.body === 'fields').map(item => item.operation);
			return operations.length ? [{ displayName: 'Fields (JSON)', name: name('fields'), type: 'json', required: true, default: '{}',
				description: 'Fields of this fixed public API operation. Use current opaque IDs/references; credentials, routing, recipients and actor authority cannot be overridden here.',
				displayOptions: visible({ resource: [resource.value], operation: operations }) } satisfies INodeProperties] : [];
		}),
		...RESOURCES.filter(resource => !['lead', 'task', 'notification'].includes(resource.value)).flatMap(resource => {
			const operations = TOTEM_STUDIO_V2_OPERATIONS.filter(item => item.resource === resource.value && item.idempotency).map(item => item.operation);
			return operations.length ? [{ displayName: 'Idempotency Key', name: name('idempotencyKey'), type: 'string', default: '',
				description: 'Keep one key for the same logical action. Hosted defaults derive from the original verified dispatch/action, including across n8n retries; uncertain effects are never repeated with a fresh key.',
				displayOptions: visible({ resource: [resource.value], operation: operations }) } satisfies INodeProperties] : [];
		}),
		...RESOURCES.flatMap(resource => {
			const operations = TOTEM_STUDIO_V2_OPERATIONS.filter(item => item.resource === resource.value && item.kind === 'operation' && item.endpoint).map(item => item.operation);
			return operations.length ? [
				{ displayName: 'Wait for Completion', name: name('waitForCompletion'), type: 'boolean', default: false,
					description: 'Whether to observe the same accepted operation with read requests only. The deadline returns its latest known status; queued or running is not a completed business action.',
					displayOptions: visible({ resource: [resource.value], operation: operations }) },
				{ displayName: 'Maximum Wait (Seconds)', name: name('maxWaitSeconds'), type: 'number', default: 20,
					typeOptions: { minValue: 1, maxValue: 60 },
					description: 'Bounded observation time. Reaching it never resubmits the action or manufactures success. Use Operation: Get with the returned operation ID to check later.',
					displayOptions: visible({ resource: [resource.value], operation: operations, waitForCompletion: [true] }) },
			] satisfies INodeProperties[] : [];
		}),
		{
			displayName: 'Notes View', name: name('notesView'), type: 'options', default: 'inventory',
			options: [{ name: 'Inventory Version', value: 'inventory' }, { name: 'Current Source', value: 'source' }],
			description: 'Source returns current unversioned notes with lns1_ ETags. Note bodies still require their explicit content grant.',
			displayOptions: visible({ resource: ['lead'], operation: ['notes'] }),
		},
		{
			displayName: 'Idempotency Key', name: name('idempotencyKey'), type: 'string', default: '',
			description: 'Leave empty to generate one key per execution item, reused on retries. To reconcile another execution, supply its original key and identical request. Never retry an unknown outcome with a new key.',
			displayOptions: visible({ resource: ['lead'], operation: writes }),
		},
		{
			displayName: 'Idempotency Key', name: name('idempotencyKey'), type: 'string', default: '',
			description: 'Leave empty to generate one key per execution item, reused on retries. Keep the original key to reconcile an unknown outcome; do not submit a new task request.',
			displayOptions: visible({ resource: ['task'], operation: ['create', 'complete'] }),
		},
		{
			displayName: 'Idempotency Key', name: name('idempotencyKey'), type: 'string', default: '',
			description: 'Leave empty to generate one key per execution item, reused on retries. Keep that key to reconcile an unknown outcome before creating another notification.',
			displayOptions: visible({ resource: ['notification'], operation: ['create'] }),
		},
		{
			displayName: 'Phone Number',
			name: name('phoneNumber'),
			type: 'string',
			required: true,
			default: '',
			placeholder: '+34600000000',
			description: 'Exact phone with its country prefix',
			displayOptions: visible({ resource: ['lead'], operation: ['findByPhone'] }),
		},
		{
			displayName: 'Email',
			name: name('email'),
			type: 'string',
			required: true,
			default: '',
			placeholder: 'customer@example.com',
			displayOptions: visible({ resource: ['lead'], operation: ['findByEmail'] }),
		},
		{
			displayName: 'Limit',
			name: name('limit'),
			type: 'number',
			typeOptions: { minValue: 1, maxValue: 100 },
			default: 100,
			description: 'Max number of results to return',
			displayOptions: visible({
				resource: ['lead', 'board', 'call', 'conversation', 'booking', 'notification', 'sync'],
				operation: paged,
			}),
		},
		{
			displayName: 'Cursor',
			name: name('cursor'),
			type: 'string',
			default: '',
			description:
				'The next_cursor from the same endpoint and team. Leave empty for the first page.',
			displayOptions: visible({
				resource: ['lead', 'board', 'call', 'conversation', 'booking', 'notification', 'sync'],
				operation: paged,
			}),
		},
	];
}

export async function getTotemPublicApiTeamOptions(
	context: ILoadOptionsFunctions,
	credentialType = TOTEM_STUDIO_V2_CREDENTIAL,
) {
	const identity = await getTotemStudioV2Identity(context, credentialType);
	return identity.teams.map(({ id, label }) => ({ name: label + ' (' + id + ')', value: id }));
}

function text(value: unknown, maximum = 128): string {
	const result = cleanString(typeof value === 'string' ? value : '');
	if (
		!result ||
		result.length > maximum ||
		Array.from(result).some(
			(character) => character.charCodeAt(0) <= 31 || character.charCodeAt(0) === 127,
		)
	)
		throw new TotemStudioV2ClientError('invalid_request', 400);
	return result;
}

/** Main node and compatibility alias call the same executor; runtime auth is handled elsewhere. */
export async function executeTotemPublicApi(
	context: IExecuteFunctions,
	options: PublicApiNodeOptions = {},
): Promise<INodeExecutionData[][]> {
	const output: INodeExecutionData[] = [];
	let identityPromise: Promise<TotemStudioV2Identity> | undefined;
	const getIdentity = (retryCrmRead = false) => {
		identityPromise ??= getTotemStudioV2Identity(context, options.credentialType, { retryCrmRead });
		return identityPromise;
	};
	for (let index = 0; index < context.getInputData().length; index++) {
		let write: ReturnType<typeof preparePublicApiWrite> | undefined;
		let acceptedOperationId: string | undefined;
		let reconcileBooking: (() => Promise<IDataObject>) | undefined;
		const fieldsState: PublicApiFieldsState = {};
		try {
			const get = (name: string, fallback?: string | number | boolean) =>
				context.getNodeParameter(parameterName(name, options.prefix), index, fallback);
			const resource = options.resource ?? String(get('resource'));
			const operation = String(get('operation'));
			const registration = resolveTotemStudioV2Operation(resource, operation);
			if (!registration) throw new TotemStudioV2ClientError('invalid_request', 400);
			if (registration.kind === 'identity') {
				if (get('automationWriteContext', INHERIT_TOTEM_EXECUTION_CONTEXT) !== INHERIT_TOTEM_EXECUTION_CONTEXT)
					throw new TotemStudioV2ClientError('invalid_request', 400);
				const identity = await getIdentity();
				output.push({
					json: {
						ok: true,
						connected: true,
						integration: identity.connection,
						teams: identity.teams,
						scopes: identity.capabilities,
						...(identity.requestId ? { requestId: identity.requestId } : {}),
					},
					pairedItem: { item: index },
				});
				continue;
			}
			const selectedTeamParameter = get('teamId', '');
			const team = registration.team ? text(selectedTeamParameter) : undefined;
			if (team && !validPublicId(team, 'team'))
				throw new TotemStudioV2ClientError('invalid_request', 400);
			const rawRecordId = registration.idPrefix ? get('recordId', '') : undefined;
			// An Agent's lead action that names no lead takes the one this execution registered.
			const registeredLead = resource === 'lead' && REGISTERED_LEAD_ACTIONS.has(operation) && isAgentToolExecution(context)
				&& (rawRecordId === undefined || rawRecordId === null || typeof rawRecordId === 'string' && !cleanString(rawRecordId));
			let id = registration.idPrefix && !registeredLead ? text(rawRecordId) : undefined;
			if (registration.idPrefix && !registeredLead && !validPublicId(id, registration.idPrefix))
				throw new TotemStudioV2ClientError('invalid_request', 400);
			const note = registration.note ? text(get('noteId'), 256) : undefined;
			if (note && !validPublicId(note, 'note', 256)) throw new TotemStudioV2ClientError('invalid_request', 400);
			const rawIfMatch = registration.conditional || registration.sourceCondition ? get('ifMatch', '') : undefined;
			const ifMatch = rawIfMatch === '' ? undefined : rawIfMatch;
			const validCondition = (target: string | undefined) => !registration.conditional || (registration.bookingAction ? validBookingActionEtag(ifMatch)
				: registration.customValues ? validCustomValuesEtag(ifMatch) : validResourceEtag(ifMatch, note ?? target));
			if (!registeredLead && !validCondition(id))
				throw new TotemStudioV2ClientError('invalid_request', 400);
			let body = registration.body === 'empty' ? {}
				: registration.body === 'fields' || registration.kind === 'mutation' && registration.method !== 'DELETE'
					? readPublicApiFields(context, index, parameterName('fields', options.prefix), resource, operation, () => get('fields', '{}'), fieldsState) : undefined;
			if (resource === 'decisionRequest' && operation === 'create' && body)
				body = await decisionAttachmentsFromBinary(context, index, get('attachmentBinaryProperties', ''), body);
			if (resource === 'crm' && operation === 'scheduleContact') {
				const mode = get('scheduleTimeMode', 'iso');
				if (mode !== 'iso' && mode !== 'local') throw new TotemStudioV2ClientError('invalid_request', 400);
				if (mode === 'local') {
					if (!body || body.contact_at !== undefined) throw new TotemStudioV2ClientError('invalid_request', 400);
					const part = (value: string) => {
						const raw = get(value, '');
						if (typeof raw !== 'number' && typeof raw !== 'string') throw new TotemStudioV2ClientError('invalid_request', 400);
						return raw;
					};
					const zone = get('contactTimezone', '');
					if (typeof zone !== 'string') throw new TotemStudioV2ClientError('invalid_request', 400);
					const composed = composeContactAtMs({ year: part('contactYear'), month: part('contactMonth'), day: part('contactDay'), hour: part('contactHour'), minute: part('contactMinute'), timezone: zone });
					if (!composed.ok) throw new TotemStudioV2ClientError('invalid_request', 400);
					body = { ...body, contact_at: new Date(composed.ms).toISOString() };
				}
			}
			const businessOperation = registration.endpoint ?? registration.apiOperation;
			// No published Agent write takes an empty body: a lost or empty Fields is
			// answered locally so the Agent can correct it, never sent as {}.
			const emptyAgentWrite = fieldsState.agentFields && (registration.kind === 'mutation' || registration.kind === 'operation')
				&& (!body || Object.keys(body).length === 0);
			if (emptyAgentWrite || fieldsState.fieldsArgumentMissing && businessOperation
				&& !validBusinessRequest(businessOperation, body, true) && !validBusinessRequest(businessOperation, body, false))
				throw new TotemStudioV2ClientError('tool_arguments_missing', undefined, true);
			if (registration.sourceCondition && ifMatch !== undefined && !validSourceEtag(ifMatch, body?.lead_id))
				throw new TotemStudioV2ClientError('invalid_request', 400);
			if (registration.kind === 'knowledge') {
				const query = get('knowledgeQuery', '');
				const maximum = Number(get('maxResults', 4));
				if (typeof query !== 'string' || !query.trim() || query.trim().length > 1_000
					|| !Number.isInteger(maximum) || maximum < 1 || maximum > 8)
					throw new TotemStudioV2ClientError('invalid_request', 400);
				body = { query: query.trim(), max_results: maximum };
			}
			const wait = registration.kind === 'operation' && registration.endpoint ? get('waitForCompletion', false) : false;
			const maxWaitSeconds = wait === true ? Number(get('maxWaitSeconds', 20)) : 20;
			if (typeof wait !== 'boolean' || wait && (!Number.isInteger(maxWaitSeconds) || maxWaitSeconds < 1 || maxWaitSeconds > 60))
				throw new TotemStudioV2ClientError('invalid_request', 400);
			let intent: IDataObject = { resource, operation, ...(team ? { team } : {}), ...(id ? { id } : {}), ...(note ? { note } : {}), ...(ifMatch ? { ifMatch } : {}), ...(body ? { body } : {}) };
			if (!registeredLead && (registration.kind === 'mutation' || registration.idempotency))
				preflightPublicApiWrite(context, index, intent, get('idempotencyKey', ''));
			let value: string | undefined;
			if (registration.kind === 'search') {
				value = text(get(operation === 'findByPhone' ? 'phoneNumber' : 'email'), 254);
				if (operation === 'findByPhone') {
					value = value.replace(/[().\s-]/gu, '');
					if (!/^\+?[0-9]{5,15}$/u.test(value))
						throw new TotemStudioV2ClientError('invalid_request', 400);
				} else {
					value = value.toLowerCase();
					if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(value))
						throw new TotemStudioV2ClientError('invalid_request', 400);
				}
			}
			let query: IDataObject | undefined;
			if (['list', 'activities', 'feed'].includes(registration.kind)) {
				const limit = Number(get('limit', 100));
				const cursor = get('cursor', '');
				if (
					!Number.isInteger(limit) ||
					limit < 1 ||
					limit > 100 ||
					typeof cursor !== 'string' ||
					cursor.length > 8192
				)
					throw new TotemStudioV2ClientError('invalid_request', 400);
				query = { limit, ...(cursor ? { cursor } : {}) };
				if (resource === 'lead' && operation === 'notes') {
					const view = get('notesView', 'inventory');
					if (view !== 'inventory' && view !== 'source') throw new TotemStudioV2ClientError('invalid_request', 400);
					if (view === 'source') query.view = 'source';
				}
			}
			const identity = await getIdentity(registration.apiOperation === 'crm.context');
			const selectedExecutionTeam = identity.principalKind === 'automation_service' && !registration.team && selectedTeamParameter !== '' && selectedTeamParameter !== undefined
				? text(selectedTeamParameter) : team;
			const executionAuthority = resolvePublicApiExecutionContext(context, index,
				get('automationWriteContext', INHERIT_TOTEM_EXECUTION_CONTEXT), identity, selectedExecutionTeam);
			if (businessOperation === 'bookings.forLead' && fieldsState.agentFields && !body?.service_slug
				&& isHostedChatBookingTool(context, executionAuthority, 'verify')) throw new TotemStudioV2ClientError('tool_arguments_missing', undefined, true);
			if (registeredLead) {
				id = registeredSourceLead(context, executionAuthority);
				if (!validCondition(id)) throw new TotemStudioV2ClientError('invalid_request', 400);
				intent = { ...intent, id };
				if (registration.kind === 'mutation' || registration.idempotency)
					preflightPublicApiWrite(context, index, intent, get('idempotencyKey', ''));
			}
			if (resource === 'lead' && operation === 'update' && executionAuthority && id && body
				&& typeof body.stage === 'string' && !validPublicId(body.stage, 'stg')) {
				body = { ...body, stage: await stageNamedExactly(context, { identity, authority: executionAuthority, leadId: id, name: body.stage }, options.credentialType) };
				intent = { ...intent, body };
			}
			if (registration.kind === 'mutation' || registration.idempotency)
				write = preparePublicApiWrite(context, index, intent, get('idempotencyKey', ''), executionAuthority);
			const selectedBooking = fieldsState.agentFields && registration.endpoint === 'bookings.create' && body?.service_slug
				&& body.starts_at_business && isHostedChatBookingTool(context, executionAuthority, 'book') ? bookingSelection(body) : undefined;
			if (selectedBooking && executionAuthority) {
				const team = executionAuthority.apiTeamId;
				reconcileBooking = () => reconcileSelectedBooking(selectedBooking, team, () =>
					executeTotemStudioV2Operation(context, { resource: 'booking', operation: 'forLead', team, identity,
						executionAuthority, body: selectedBooking }, options.credentialType));
			}
			let response = await executeTotemStudioV2Operation(
				context,
				{
					resource,
					operation,
					identity,
					...(executionAuthority ? { executionAuthority } : {}),
					...(team ? { team } : {}),
					...(id ? { id } : {}),
					...(value ? { value } : {}),
					...(query ? { query } : {}),
					...(note ? { note } : {}),
					...(body ? { body } : {}),
					...(write ? { idempotencyKey: write.key } : {}),
					...(typeof ifMatch === 'string' ? { ifMatch } : {}),
				},
				options.credentialType,
			);
			if (response.data.object === 'operation' && validPublicId(response.data.id, 'op')) acceptedOperationId = response.data.id;
			if (resource === 'lead' && operation === 'upsert' && executionAuthority) rememberRegisteredSourceLead(context, executionAuthority, response.data);
			let observation: PublicApiOperationObservation | undefined;
			let bookingReconciliation: IDataObject | undefined;
			if (wait && acceptedOperationId) {
				const read = (id: string, observationTimeoutMs: number) => executeTotemStudioV2Operation(context, { resource: 'operation', operation: 'get', id, identity,
					observationTimeoutMs, ...(team ? { team } : {}), ...(executionAuthority ? { executionAuthority } : {}) }, options.credentialType);
				const legacyChatWait = selectedBooking && maxWaitSeconds === 20 && String(context.getNode().parameters.toolDescription).includes('Waits up to 20 seconds for this same operation.');
				const waited = await waitForPublicApiOperation(response, { maxWaitSeconds: legacyChatWait ? 60 : maxWaitSeconds, read });
				response = waited;
				observation = waited.observation;
				if (reconcileBooking && needsBookingReconciliation(response.data)) {
					try {
						const current = await read(acceptedOperationId, 5_000);
						if (current.data.endpoint === response.data.endpoint) {
							response = current;
							observation = undefined;
						}
					} catch { /* Preserve the last observed operation and consult the selected appointment. */ }
					if (needsBookingReconciliation(response.data)) bookingReconciliation = await reconcileBooking();
				}
			}
			const read = async (resource: 'library' | 'attachment', operation: 'prepared' | 'resolve', reference: string) => {
				const selectedTeam = team ?? executionAuthority?.apiTeamId;
				if (!selectedTeam) throw new TotemStudioV2ClientError('capability_denied', 403);
				return (await executeTotemStudioV2Operation(context, { resource, operation, identity, team: selectedTeam, body: { reference },
					...(executionAuthority ? { executionAuthority } : {}) }, options.credentialType)).data;
			};
			const visitorResponse: PublicVisitorResponse | undefined = response.data.object === 'library_prepared_response'
				? await formatPreparedVisitorResponse(response.data, reference => read('attachment', 'resolve', reference))
				: await resolvePreparedVisitorResponse(response.data.object === 'operation' ? response.data.result : undefined,
					{ prepared: reference => read('library', 'prepared', reference), attachment: reference => read('attachment', 'resolve', reference) });
			let registrationMessage: string | undefined;
			if (fieldsState.canonicalChatLeadRegistration && response.data.object === 'lead_source_mutation') {
				const summary = response.data.lead === null ? 'CRM registration completed without a linked lead.'
					: response.data.changed ? 'CRM lead saved.' : 'CRM lead already exists.';
				registrationMessage = summary + HUMAN_CALLBACK_GUIDANCE;
			}
			let resultData = response.data;
			if (body?.service_slug && response.data.object === 'booking_availability') {
				const result = response.data;
				const slots = result.slots as IDataObject[], options = result.options as IDataObject[];
				resultData = { object: result.object, service_slug: body.service_slug, timezone: result.timezone, expires_at: result.expires_at,
					options: options.map(({ label, duration_minutes }) => ({ label, duration_minutes })),
					slots: slots.map(({ starts_at_business, ends_at_business, remaining_seats, remaining_units }) =>
						({ starts_at_business, ends_at_business, remaining_seats, remaining_units })) };
			}
			output.push({
				json: {
					...resultData,
					ok: true,
					...(registrationMessage ? { message: registrationMessage } : {}),
					...(response.requestId ? { requestId: response.requestId } : {}),
					...(response.etag ? { etag: response.etag } : {}),
					...(write ? { idempotencyKey: write.key } : {}),
					...(observation ? { observation: { status: observation.status, code: observation.code } } : {}),
					...(bookingReconciliation ? { bookingReconciliation } : {}),
					...(visitorResponse ? { visitorResponse: visitorResponse as unknown as IDataObject } : {}),
				},
				pairedItem: { item: index },
			});
		} catch (error) {
			const safeError = error instanceof PreparedVisitorResponseError ? new TotemStudioV2ClientError('gateway_contract_error')
				: totemStudioV2ErrorCause(error) ?? new TotemStudioV2ClientError('gateway_unavailable', undefined, true);
			if (write && safeError.code === 'outcome_unknown') write.unknown = true;
			const result = buildTotemStudioV2ErrorResult(safeError);
			if (reconcileBooking && safeError.code === 'outcome_unknown') result.bookingReconciliation = await reconcileBooking();
			if (fieldsState.canonicalChatLeadRegistration) result.message = String(result.message) + HUMAN_CALLBACK_GUIDANCE;
			if (write) result.idempotencyKey = write.key;
			if (acceptedOperationId) result.operationId = acceptedOperationId;
			if (shouldContinueOnError(context)) {
				output.push({ json: result, pairedItem: { item: index } });
				continue;
			}
			const message = String(result.message) + (result.idempotencyKey ? ` Idempotency key: ${String(result.idempotencyKey)}` : '');
			throw new NodeOperationError(context.getNode(), safeError, { itemIndex: index, message });
		}
	}
	return [output];
}
