/**
 * Notifly agent - triggers a Notifly workflow for each notification.
 *
 * The workflow, not Cinephage, decides which channels (email, SMS, push, chat,
 * in-app) deliver the message. The API key goes in the `Authorization` header.
 */

import {
	type AgentConfig,
	type AgentResult,
	type NotificationAgent,
	type RenderedNotification,
	stringField,
	withTimeout
} from '../core/agent.js';

const TRIGGER_URL = 'https://api.notifly.io/v1/events/trigger';

async function post(config: AgentConfig, message: RenderedNotification): Promise<AgentResult> {
	const apiKey = stringField(config, 'apiKey');
	const workflow = stringField(config, 'workflow');
	const subscriberId = stringField(config, 'subscriberId');
	if (!apiKey || !workflow || !subscriberId) {
		return { ok: false, error: 'Notifly API key, workflow ID and subscriber ID are all required' };
	}

	const body = JSON.stringify({
		name: workflow,
		to: { subscriberId },
		payload: {
			event: message.event,
			title: message.title,
			body: message.body,
			url: message.url ?? null,
			imageUrl: message.imageUrl ?? null,
			fields: message.fields
		}
	});

	const attempt = await withTimeout((signal) =>
		fetch(TRIGGER_URL, {
			method: 'POST',
			headers: { 'content-type': 'application/json', authorization: `ApiKey ${apiKey}` },
			body,
			signal
		})
	);
	if (!attempt.ok || !attempt.value) {
		return { ok: false, status: attempt.status, error: attempt.error ?? 'Request failed' };
	}

	const response = attempt.value;
	if (!response.ok) {
		const text = (await response.text().catch(() => '')).slice(0, 300);
		return {
			ok: false,
			status: response.status,
			error: text ? `${response.status} ${text}` : `HTTP ${response.status}`
		};
	}

	// Notifly answers 201 even when the workflow did not run (unknown workflow ID).
	const data = (await response.json().catch(() => ({})))?.data;
	if (data?.acknowledged !== true || data?.status !== 'processed') {
		return {
			ok: false,
			status: response.status,
			error: `Notifly did not run workflow '${workflow}'`
		};
	}
	return { ok: true, status: response.status };
}

export const notiflyAgent: NotificationAgent = {
	id: 'notifly',
	label: 'Notifly',
	fields: [
		{
			key: 'apiKey',
			labelKey: 'notifications_field_notiflyApiKey',
			type: 'password',
			secret: true,
			required: true,
			helpKey: 'notifications_help_notiflyApiKey'
		},
		{
			key: 'workflow',
			labelKey: 'notifications_field_notiflyWorkflow',
			type: 'text',
			required: true,
			placeholder: 'cinephage-events',
			helpKey: 'notifications_help_notiflyWorkflow'
		},
		{
			key: 'subscriberId',
			labelKey: 'notifications_field_notiflySubscriber',
			type: 'text',
			required: true,
			helpKey: 'notifications_help_notiflySubscriber'
		}
	],
	send: (config, message) => post(config, message),
	test: (config, message) => post(config, message)
};
