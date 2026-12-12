/**
 * Telegram transport contract: the Bot API request shape, HTML escaping,
 * the optional forum topic, and that the bot token never leaks into an error.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { formatTelegramText, telegramAgent } from './telegram.js';
import type { RenderedNotification } from '../core/agent.js';

const message: RenderedNotification = {
	event: 'import',
	title: 'Imported: Arrival (2016)',
	body: 'Movie imported into the library',
	color: 0x57f287,
	url: 'https://cinephage.example.com/movie/1',
	fields: [{ name: 'Quality', value: '1080p WEB-DL' }],
	timestamp: '2026-01-01T00:00:00.000Z'
};

const config = { botToken: '123456:ABC-secret', chatId: '-1001234567890' };

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('telegram agent', () => {
	it('posts sendMessage with HTML parse mode to the bot endpoint', async () => {
		const fetchMock = vi.fn().mockResolvedValue(new Response('{"ok":true}', { status: 200 }));
		vi.stubGlobal('fetch', fetchMock);

		const result = await telegramAgent.send(config, message, { event: 'import' });

		expect(result).toEqual({ ok: true, status: 200 });
		const [url, init] = fetchMock.mock.calls[0];
		expect(url).toBe('https://api.telegram.org/bot123456:ABC-secret/sendMessage');
		expect(init.method).toBe('POST');
		expect(init.headers['content-type']).toBe('application/json');

		const body = JSON.parse(init.body);
		expect(body).toMatchObject({ chat_id: '-1001234567890', parse_mode: 'HTML' });
		expect(body).not.toHaveProperty('message_thread_id');
		expect(body.text).toContain('<b>Imported: Arrival (2016)</b>');
		expect(body.text).toContain('<b>Quality:</b> 1080p WEB-DL');
		expect(body.text).toContain('<a href="https://cinephage.example.com/movie/1">');
	});

	it('sends to a forum topic when a topic ID is set', async () => {
		const fetchMock = vi.fn().mockResolvedValue(new Response('{"ok":true}', { status: 200 }));
		vi.stubGlobal('fetch', fetchMock);

		await telegramAgent.send({ ...config, topicId: '42' }, message, { event: 'import' });

		expect(JSON.parse(fetchMock.mock.calls[0][1].body).message_thread_id).toBe(42);
	});

	it('rejects a topic ID that is not a positive integer without calling out', async () => {
		const fetchMock = vi.fn();
		vi.stubGlobal('fetch', fetchMock);

		const result = await telegramAgent.send({ ...config, topicId: 'general' }, message, {
			event: 'import'
		});

		expect(result.ok).toBe(false);
		expect(result.error).toMatch(/topic/i);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('escapes HTML in every piece of rendered text', () => {
		const text = formatTelegramText({
			...message,
			title: 'Tom & Jerry <2025>',
			body: 'a < b > c',
			url: 'https://x.test/?a=1&b="2"',
			fields: [{ name: 'Release', value: 'Show.S01<E01>&Co' }]
		});

		expect(text).toContain('<b>Tom &amp; Jerry &lt;2025&gt;</b>');
		expect(text).toContain('a &lt; b &gt; c');
		expect(text).toContain('Show.S01&lt;E01&gt;&amp;Co');
		expect(text).toContain('href="https://x.test/?a=1&amp;b=&quot;2&quot;"');
	});

	it('keeps the text within Telegram’s 4096 character limit', () => {
		const text = formatTelegramText({
			...message,
			body: Array.from({ length: 800 }, (_, i) => `Episode ${i} <ready>`).join('\n')
		});

		expect(text.length).toBeLessThanOrEqual(4096);
		expect(text.startsWith('<b>Imported: Arrival (2016)</b>')).toBe(true);
		expect(text).toContain('Open in Cinephage</a>');
	});

	it('reports a non-2xx answer as a failed delivery with the status', async () => {
		vi.stubGlobal(
			'fetch',
			vi
				.fn()
				.mockResolvedValue(
					new Response('{"ok":false,"description":"Bad Request: chat not found"}', { status: 400 })
				)
		);

		const result = await telegramAgent.send(config, message, { event: 'import' });

		expect(result.ok).toBe(false);
		expect(result.status).toBe(400);
		expect(result.error).toContain('chat not found');
	});

	it('scrubs the bot token from a network error', async () => {
		vi.stubGlobal(
			'fetch',
			vi
				.fn()
				.mockRejectedValue(
					new Error('connect failed for https://api.telegram.org/bot123456:ABC-secret/sendMessage')
				)
		);

		const result = await telegramAgent.send(config, message, { event: 'import' });

		expect(result.ok).toBe(false);
		expect(result.error).not.toContain('ABC-secret');
		expect(result.error).toContain('[redacted]');
	});

	it('fails fast when the token or chat ID is missing', async () => {
		const result = await telegramAgent.send({ botToken: 'x' }, message, { event: 'import' });
		expect(result.ok).toBe(false);
		expect(result.error).toMatch(/chat ID/);
	});

	it('sends the canned test message from test()', async () => {
		const fetchMock = vi.fn().mockResolvedValue(new Response('{"ok":true}', { status: 200 }));
		vi.stubGlobal('fetch', fetchMock);

		await telegramAgent.test(config, {
			...message,
			event: 'test',
			title: 'Cinephage test notification'
		});

		const body = JSON.parse(fetchMock.mock.calls[0][1].body);
		expect(body.text).toContain('Cinephage test notification');
	});

	it('stores the bot token as a secret', () => {
		const token = telegramAgent.fields.find((field) => field.key === 'botToken');
		expect(token?.secret).toBe(true);
	});
});
