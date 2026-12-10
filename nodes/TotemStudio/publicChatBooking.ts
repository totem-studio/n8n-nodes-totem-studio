import type { IDataObject, IExecuteFunctions } from 'n8n-workflow';
import { chatBookingSelectionFields } from './publicApiBusiness';
import { INHERIT_TOTEM_EXECUTION_CONTEXT, totemExecutionSourceParents } from './runtimeExecutionContext';
import type { PublicApiExecutionAuthority } from './publicApiExecutionContext';
import { validPublicId } from './totemStudioV2Client';

/** Match the compiler's saved bindings and the requesting agent's typed, prepared message source. */
export function isHostedChatBookingTool(context: IExecuteFunctions, authority: PublicApiExecutionAuthority | undefined, tool: 'book' | 'verify'): boolean {
	if (!authority) return false;
	const node = context.getNode(), params = node.parameters;
	const expectedName = tool === 'book' ? 'Book appointment in TotemStudio' : 'Check selected appointment in TotemStudio';
	const expectedDescription = tool === 'book' ? 'After the customer chooses a returned time,' : 'Verify the exact visit previously requested by the customer in this conversation.';
	return node.name === expectedName && node.type === 'n8n-nodes-totem-studio.totemStudioPublicTool'
		&& params?.descriptionType === 'manual' && (tool !== 'book' || params.waitForCompletion === true)
		&& params.automationWriteContext === INHERIT_TOTEM_EXECUTION_CONTEXT
		&& params.teamId === "={{ $('Save inbound message').first().json.apiTeamId }}"
		&& typeof params.toolDescription === 'string' && params.toolDescription.startsWith(expectedDescription)
		&& totemExecutionSourceParents(context).some(parent => parent.type === 'CUSTOM.totemStudioMessageSource'
			&& parent.name === 'Save inbound message' && parent.parameters?.compatibleLegacyInput === false);
}

export function bookingSelection(body: IDataObject): IDataObject {
	return Object.fromEntries(Object.entries(body).filter(([key]) => chatBookingSelectionFields.includes(key)));
}

export function needsBookingReconciliation(operation: IDataObject): boolean {
	return ['queued', 'running', 'failed', 'outcome_unknown'].includes(String(operation.status))
		|| operation.status === 'succeeded' && operation.result === null;
}

/** Keep the operation receipt separate. One exact live booking can exist even if this operation failed. */
export async function reconcileSelectedBooking(selection: IDataObject, team: string, read: () => Promise<{ data: IDataObject }>): Promise<IDataObject> {
	try {
		const { data: list } = await read();
		if (list.complete === true && Array.isArray(list.data) && list.data.length === 1) {
			const booking = list.data[0];
			if (booking && typeof booking === 'object' && !Array.isArray(booking) && booking.kind === 'service_booking'
				&& booking.team === team && validPublicId(booking.lead, 'lead') && validPublicId(booking.id, 'bkg')
				&& (booking.status === 'scheduled' || booking.status === 'rescheduled') && typeof booking.starts_at === 'string'
				&& Date.parse(booking.starts_at) === Date.parse(String(selection.starts_at_business))) {
				return { status: 'confirmed_existing', booking: { id: booking.id, status: booking.status, starts_at: booking.starts_at } };
			}
		}
	} catch { /* Observation can fail independently of the original booking request. */ }
	return { status: 'unconfirmed' };
}
