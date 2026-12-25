/**
 * Telegram agent - posts through the Bot API's `sendMessage`.
 *
 * The message is sent with HTML parse mode, so every piece of rendered text
 * is escaped first: a release name with `<` or `&` in it must not turn into a
 * 400 "can't parse entities". The bot token is part of the request path, so
 * it is stored as a secret and scrubbed from any error we report.
 */

import {
	type AgentConfig,
	type AgentResult,
	type NotificationAgent,
	type RenderedNotification,
	resultFromResponse,
	stringField,
	withTimeout
} from '../core/agent.js';

const TELEGRAM_API = 'https://api.telegram.org';

/** Telegram rejects message text longer than this. */
const MAX_TEXT_LENGTH = 4096;

export function escapeHtml(value: string): string {
	return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeAttribute(value: string): string {
	return escapeHtml(value).replace(/"/g, '&quot;');
}

/** Builds the HTML message body: bold title, body, fields, and a link back. */
export function formatTelegramText(message: RenderedNotification): string {
	const head = `<b>${escapeHtml(message.title)}</b>`;
	const link = message.url ? `<a href="${escapeAttribute(message.url)}">Open in Cinephage</a>` : '';

	const sections = [message.body ? escapeHtml(message.body) : ''];
	if (message.fields.length > 0) {
		sections.push(
			message.fields
				.map((field) => `<b>${escapeHtml(field.name)}:</b> ${escapeHtml(field.value)}`)
				.join('\n')
		);
	}

	// The title and link are kept whole; only the middle is trimmed, and only
	// at a line boundary so an escape sequence or tag is never cut in half.
	const reserved = head.length + (link ? link.length + 2 : 0) + 2;
	let middle = sections.filter(Boolean).join('\n\n');
	if (reserved + middle.length > MAX_TEXT_LENGTH) {
		const budget = Math.max(0, MAX_TEXT_LENGTH - reserved - 1);
		const cut = middle.slice(0, budget);
		const lastBreak = cut.lastIndexOf('\n');
		middle = `${lastBreak > 0 ? cut.slice(0, lastBreak) : cut.replace(/&[a-z]*$/, '')}…`;
	}

	return [head, middle, link].filter(Boolean).join('\n\n');
}

function redact(text: string | undefined, token: string): string | undefined {
	return text && token ? text.split(token).join('[redacted]') : text;
}

async function post(config: AgentConfig, message: RenderedNotification): Promise<AgentResult> {
	const token = stringField(config, 'botToken');
	const chatId = stringField(config, 'chatId');
	if (!token || !chatId) {
		return { ok: false, error: 'Telegram bot token and chat ID are both required' };
	}

	const payload: Record<string, unknown> = {
		chat_id: chatId,
		text: formatTelegramText(message),
		parse_mode: 'HTML',
		link_preview_options: { is_disabled: true }
	};
	const topicId = stringField(config, 'topicId');
	if (topicId) {
		const threadId = Number(topicId);
		if (!Number.isInteger(threadId) || threadId <= 0) {
			return { ok: false, error: 'Telegram topic ID must be a positive whole number' };
		}
		payload.message_thread_id = threadId;
	}

	const attempt = await withTimeout((signal) =>
		fetch(`${TELEGRAM_API}/bot${token}/sendMessage`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(payload),
			signal
		})
	);
	if (!attempt.ok || !attempt.value) {
		return {
			ok: false,
			status: attempt.status,
			error: redact(attempt.error, token) ?? 'Request failed'
		};
	}
	const result = await resultFromResponse(attempt.value);
	return result.error ? { ...result, error: redact(result.error, token) } : result;
}

export const telegramAgent: NotificationAgent = {
	id: 'telegram',
	label: 'Telegram',
	personal: true,
	fields: [
		{
			key: 'botToken',
			labelKey: 'notifications_field_telegramToken',
			type: 'password',
			secret: true,
			required: true,
			helpKey: 'notifications_help_telegramToken'
		},
		{
			key: 'chatId',
			labelKey: 'notifications_field_telegramChatId',
			type: 'text',
			required: true,
			helpKey: 'notifications_help_telegramChatId',
			placeholder: '-1001234567890'
		},
		{
			key: 'topicId',
			labelKey: 'notifications_field_telegramTopic',
			type: 'text',
			helpKey: 'notifications_help_telegramTopic'
		}
	],
	send: (config, message) => post(config, message),
	test: (config, message) => post(config, message)
};
