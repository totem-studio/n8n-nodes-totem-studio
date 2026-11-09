import type { IDataObject, INodeProperties, IWebhookDescription, IWebhookFunctions, IWebhookResponseData } from 'n8n-workflow';
import { cleanString } from './publicApiUtils';

type WebsiteFormBody = Record<string, unknown>;

function text(value: unknown): string {
	return typeof value === 'string' || typeof value === 'number'
		? cleanString(String(value))
		: '';
}

function isObject(value: unknown): value is WebsiteFormBody {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function allowedOrigins(value: unknown): string[] {
	const raw = typeof value === 'string' || typeof value === 'number' ? String(value) : '';
	return raw
		.split(/[\n,]+/)
		.map((origin) => origin.trim().replace(/\/+$/, ''))
		.filter(Boolean);
}

function hasHoneypotValue(value: unknown): boolean {
	if (value === null || value === undefined) return false;
	if (typeof value === 'string') return value.trim().length > 0;
	if (Array.isArray(value)) return value.length > 0;
	if (typeof value === 'object') return Object.keys(value).length > 0;
	return true;
}

export function getFormHeader(header: string | string[] | undefined): string {
	return (Array.isArray(header) ? header[0] : header) ?? '';
}

export const websiteFormWebhooks: IWebhookDescription[] = [
	{
		name: 'default',
		httpMethod: 'POST',
		// The final Totem Studio Lead Intake response is returned to the
		// website server, so it can only show success after persistence.
		responseMode: 'lastNode',
		path: '={{$parameter["teamName"].toString().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}}-website-form',
		isFullPath: true,
		nodeType: 'webhook',
	},
];

export const websiteFormProperties: INodeProperties[] = [
	{
		displayName: 'Allowed Browser Origins',
		name: 'allowedOrigins',
		type: 'string',
		typeOptions: { rows: 3 },
		noDataExpression: true,
		default: '*',
		placeholder: 'https://example.com, https://www.example.com',
		description:
			'Comma- or newline-separated browser origins. Use * or leave empty to accept every origin. This is a browser control, not authentication; non-browser callers can omit Origin.',
	},
	{
		displayName: 'Honeypot Field',
		name: 'honeypotField',
		type: 'string',
		noDataExpression: true,
		default: '',
		placeholder: 'website',
		description:
			'Optional top-level hidden form field. A non-empty value is acknowledged but does not run the workflow.',
	},
	{
		displayName: 'Team Name',
		name: 'teamName',
		type: 'string',
		noDataExpression: true,
		required: true,
		default: '',
		placeholder: 'Lovella Beauty',
		description:
			'Human-readable team name. It is auto-slugified for the webhook URL (for example, "Lovella Beauty" → lovella-beauty-website-form).',
	},
	{
		displayName: 'Team ID',
		name: 'teamId',
		type: 'string',
		noDataExpression: true,
		required: true,
		default: '',
		placeholder: 'PHcjfinlfIH7UduFp2Np',
		description:
			'Totem Studio team document ID. The trigger takes teamId from this workflow setting.',
	},
];

export async function receiveWebsiteForm(
	this: IWebhookFunctions,
	authorize: (headers: ReturnType<IWebhookFunctions['getRequestObject']>['headers']) => Promise<string | undefined>,
	onOriginRejected?: () => void,
): Promise<IWebhookResponseData> {
	const req = this.getRequestObject();
	const res = this.getResponseObject();
	const configuredOrigins = allowedOrigins(this.getNodeParameter('allowedOrigins'));
	const acceptsEveryOrigin = configuredOrigins.length === 0 || configuredOrigins.includes('*');
	const requestOrigin = getFormHeader(req.headers.origin).trim().replace(/\/+$/, '');
	const originAllowed =
		!requestOrigin || acceptsEveryOrigin || configuredOrigins.includes(requestOrigin);

	if (typeof res.setHeader === 'function') {
		if (acceptsEveryOrigin) {
			res.setHeader('Access-Control-Allow-Origin', '*');
		} else if (originAllowed && requestOrigin) {
			res.setHeader('Access-Control-Allow-Origin', requestOrigin);
		}
		res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
		res.setHeader(
			'Access-Control-Allow-Headers',
			'Content-Type, X-API-Key, Authorization, X-Submission-ID',
		);
		res.setHeader('Vary', 'Origin');
	}

	if (!originAllowed) {
		onOriginRejected?.();
		res.status(403).json({ error: 'Origin not allowed' });
		return { noWebhookResponse: true };
	}

	const authError = await authorize(req.headers);
	if (authError) {
		res.status(401).json({ error: authError });
		return { noWebhookResponse: true };
	}

	const teamId = text(this.getNodeParameter('teamId') as string);
	if (!teamId) {
		res.status(400).json({ error: 'Team ID is required in the node configuration' });
		return { noWebhookResponse: true };
	}

	const rawBody = this.getBodyData() as unknown;
	if (!isObject(rawBody) || Object.keys(rawBody).length === 0) {
		res.status(400).json({ error: 'A non-empty JSON object is required' });
		return { noWebhookResponse: true };
	}
	const body = rawBody;
	const honeypotField = text(this.getNodeParameter('honeypotField'));
	if (honeypotField && hasHoneypotValue(body[honeypotField])) {
		res.status(200).json({ ok: true });
		return { noWebhookResponse: true };
	}

	// A form must create a stable submission ID itself for Lead Intake's
	// idempotency. We only surface common aliases; forms with another shape
	// can map it in the following Set node without changing this trigger.
	const sourceEventId = text(
		body.sourceEventId ||
			body.source_event_id ||
			body.submissionId ||
			body.submission_id ||
			body.eventId ||
			body.id ||
			getFormHeader(req.headers['x-submission-id']),
	);
	const output: IDataObject = {
		teamId,
		sourceEventId,
		receivedAt: Date.now(),
		form: body as IDataObject,
	};

	return { workflowData: [this.helpers.returnJsonArray(output)] };
}
