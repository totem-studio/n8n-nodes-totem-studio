import { createHash, timingSafeEqual } from 'node:crypto';
import type { ICredentialTestFunction, INodeType, INodeTypeDescription, IWebhookFunctions } from 'n8n-workflow';
import { NodeConnectionTypes } from 'n8n-workflow';
import { getFormHeader, receiveWebsiteForm, websiteFormProperties, websiteFormWebhooks } from './websiteFormTrigger';

function validSecret(value: unknown): value is string {
	return typeof value === 'string' && /^[!-~]{32,}$/.test(value);
}

export class TotemStudioLeadIntakeTrigger implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Totem Studio Lead Intake Trigger',
		subtitle: 'Website form',
		name: 'totemStudioLeadIntakeTrigger',
		icon: { light: 'file:totemStudio.svg', dark: 'file:totemStudio.dark.svg' },
		group: ['trigger'],
		version: 1,
		description: 'Receive website or server lead submissions for a configured Totem Studio team',
		defaults: { name: 'Totem Studio Lead Intake Trigger' },
		inputs: [],
		outputs: [NodeConnectionTypes.Main],
		webhooks: websiteFormWebhooks,
		credentials: [{
			name: 'totemStudioLeadIntakeWebhookApi',
			required: true,
			testedBy: 'validateWebhookSecret',
			displayOptions: { show: { authentication: ['apiKey'] } },
		}],
		properties: [
			{
				displayName: 'POST a JSON object to the URL shown above. The path is generated from Team Name as {team-slug}-website-form.',
				name: 'webhookNotice', type: 'notice', default: '',
			},
			{
				displayName: 'Authentication', name: 'authentication', type: 'options', default: 'none', noDataExpression: true,
				options: [
					{ name: 'API Key (Server Only)', value: 'apiKey', description: 'Require the dedicated webhook secret in X-API-Key or Authorization: Bearer' },
					{ name: 'Public Form (No Secret)', value: 'none', description: 'Accept browser form submissions without a shared secret' },
				],
			},
			...websiteFormProperties,
		],
	};

	methods = {
		credentialTest: {
			validateWebhookSecret: (async function (credential) {
				return validSecret(credential.data?.webhookSecret)
					? { status: 'OK', message: 'Webhook secret is configured' }
					: { status: 'Error', message: 'Enter a webhook secret with at least 32 printable ASCII characters and no spaces' };
			}) satisfies ICredentialTestFunction,
		},
	};

	async webhook(this: IWebhookFunctions) {
		return receiveWebsiteForm.call(this, async (headers) => {
			const authentication = this.getNodeParameter('authentication');
			if (authentication === 'none') return;
			if (authentication !== 'apiKey') return 'Invalid authentication mode';

			const { webhookSecret } = await this.getCredentials('totemStudioLeadIntakeWebhookApi');
			if (!validSecret(webhookSecret)) return 'Webhook auth key not configured';

			const provided = getFormHeader(headers['x-api-key'])
				|| /^Bearer\s+(.+)$/i.exec(getFormHeader(headers.authorization))?.[1];
			if (!provided) return 'Unauthorized';

			const digest = (value: string) => createHash('sha256').update(value).digest();
			return timingSafeEqual(digest(provided), digest(webhookSecret)) ? undefined : 'Unauthorized';
		});
	}
}
