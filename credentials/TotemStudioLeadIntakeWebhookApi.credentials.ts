import type { ICredentialType, Icon, INodeProperties } from 'n8n-workflow';

export class TotemStudioLeadIntakeWebhookApi implements ICredentialType {
	name = 'totemStudioLeadIntakeWebhookApi';
	displayName = 'Totem Studio Lead Intake Webhook API';
	documentationUrl = 'https://totemstudio.ai/developers';
	icon: Icon = { light: 'file:totemStudio.svg', dark: 'file:totemStudio.dark.svg' };
	restrictToSupportedNodes = true as const;
	hideDomainRestrictionFields = true;
	properties: INodeProperties[] = [{
		displayName: 'Webhook Secret',
		name: 'webhookSecret',
		type: 'string',
		typeOptions: { password: true },
		default: '',
		required: true,
		description: 'Dedicated secret for the submitting server. Use at least 32 characters.',
	}];
}
