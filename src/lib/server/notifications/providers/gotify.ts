/**
 * Gotify agent - pushes to a self-hosted Gotify server's message API.
 *
 * The application token goes in the `X-Gotify-Key` header rather than the
 * query string, so it never lands in a proxy's access log.
 */

import {
	agentFetch,
	type AgentConfig,
	type AgentNetworkPolicy,
	type AgentResult,
	type NotificationAgent,
	type RenderedNotification,
	normalizeBaseUrl,
	numberField,
	resultFromResponse,
	stringField,
	withTimeout
} from '../core/agent.js';

async function post(
	config: AgentConfig,
	message: RenderedNotification,
	policy?: AgentNetworkPolicy
): Promise<AgentResult> {
	const serverUrl = stringField(config, 'serverUrl');
	const token = stringField(config, 'token');
	if (!serverUrl || !token) {
		return { ok: false, error: 'Gotify server URL and application token are both required' };
	}

	const notification: Record<string, unknown> = {};
	if (message.url) notification.click = { url: message.url };
	if (message.imageUrl) notification.bigImageUrl = message.imageUrl;

	const body = JSON.stringify({
		title: message.title,
		message: message.body,
		priority: Math.max(0, Math.min(10, Math.round(numberField(config, 'priority', 5)))),
		extras: {
			'client::display': { contentType: 'text/plain' },
			...(Object.keys(notification).length > 0 ? { 'client::notification': notification } : {})
		}
	});

	const attempt = await withTimeout((signal) =>
		agentFetch(
			`${normalizeBaseUrl(serverUrl)}/message`,
			{
				method: 'POST',
				headers: { 'content-type': 'application/json', 'x-gotify-key': token },
				body,
				signal
			},
			policy
		)
	);
	if (!attempt.ok || !attempt.value) {
		return { ok: false, status: attempt.status, error: attempt.error ?? 'Request failed' };
	}
	return resultFromResponse(attempt.value);
}

export const gotifyAgent: NotificationAgent = {
	id: 'gotify',
	label: 'Gotify',
	personal: true,
	fields: [
		{
			key: 'serverUrl',
			labelKey: 'notifications_field_gotifyServer',
			type: 'url',
			required: true,
			placeholder: 'https://gotify.example.com',
			helpKey: 'notifications_help_gotifyServer'
		},
		{
			key: 'token',
			labelKey: 'notifications_field_gotifyToken',
			type: 'password',
			secret: true,
			required: true,
			helpKey: 'notifications_help_gotifyToken'
		},
		{
			key: 'priority',
			labelKey: 'notifications_field_gotifyPriority',
			type: 'select',
			default: '5',
			options: [
				{ value: '0', labelKey: 'notifications_option_priorityMin' },
				{ value: '2', labelKey: 'notifications_option_priorityLow' },
				{ value: '5', labelKey: 'notifications_option_priorityNormal' },
				{ value: '8', labelKey: 'notifications_option_priorityHigh' },
				{ value: '10', labelKey: 'notifications_option_priorityMax' }
			]
		}
	],
	send: (config, message, _payload, policy) => post(config, message, policy),
	test: post
};
