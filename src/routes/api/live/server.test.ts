import { describe, expect, it, vi } from 'vitest';
import { createSSEStream } from '#lib/server/sse.js';
import { GET } from './+server.js';

function call(streams: string[], fetch: (path: string) => Promise<Response>) {
	const url = new URL('http://localhost/api/live');
	for (const stream of streams) url.searchParams.append('stream', stream);
	return GET({ url, fetch } as never) as Promise<Response>;
}

/** Reads the joined stream until `last` has come. */
async function readUntil(response: Response, last: string) {
	const reader = response.body!.getReader();
	const decoder = new TextDecoder();
	let text = '';
	while (!text.includes(last)) {
		const { done, value } = await reader.read();
		if (done) break;
		text += decoder.decode(value, { stream: true });
	}
	return { text, reader };
}

describe('GET /api/live', () => {
	it.each([
		[[]],
		[['/api/users']],
		[['//evil.test/api/tasks/stream']],
		[['http://evil.test/api/tasks/stream']],
		[['/api/live?stream=/api/tasks/stream']],
		[['/api/library/movies/../../settings/stream']],
		[['/api/library/movies/a%2fb/stream']],
		[Array(13).fill('/api/tasks/stream')]
	])('refuses %j', async (streams) => {
		const fetch = vi.fn();
		expect((await call(streams, fetch)).status).toBe(400);
		expect(fetch).not.toHaveBeenCalled();
	});

	it('joins the streams, names whose event it is, and stops them all', async () => {
		const cleanups = [vi.fn(), vi.fn()];
		const fetch = vi.fn(async (path: string) => {
			const index = path.startsWith('/api/tasks') ? 0 : 1;
			return createSSEStream((send) => {
				send('hello', { text: 'event: not a name\nété', index });
				return cleanups[index];
			});
		});
		const response = await call(['/api/tasks/stream', '/api/requests/stream?scope=all'], fetch);

		expect(response.headers.get('content-type')).toBe('text/event-stream');
		expect(fetch.mock.calls.map(([path]) => path)).toEqual([
			'/api/tasks/stream',
			'/api/requests/stream?scope=all'
		]);
		const { text, reader } = await readUntil(response, '"index":1}\n\n');
		expect(text).toContain('event: 0:connected\n');
		expect(text).toContain(
			`event: 0:hello\ndata: ${JSON.stringify({ text: 'event: not a name\nété', index: 0 })}\n\n`
		);
		expect(text).toContain('event: 1:hello\n');

		await reader.cancel();
		await vi.waitFor(() => {
			expect(cleanups[0]).toHaveBeenCalledTimes(1);
			expect(cleanups[1]).toHaveBeenCalledTimes(1);
		});
	});

	it('never writes one event inside another', async () => {
		const encoder = new TextEncoder();
		const parts: ReadableStreamDefaultController<Uint8Array>[] = [];
		const fetch = async () =>
			new Response(
				new ReadableStream<Uint8Array>({ start: (controller) => void parts.push(controller) })
			);
		const response = await call(['/api/tasks/stream', '/api/activity/stream'], fetch);
		parts[0].enqueue(encoder.encode('event: a\n'));
		await new Promise((resolve) => setTimeout(resolve, 5));
		parts[1].enqueue(encoder.encode('event: b\ndata: 2\n\n'));
		await new Promise((resolve) => setTimeout(resolve, 5));
		parts[0].enqueue(encoder.encode('data: 1\n\n'));
		const { text } = await readUntil(response, 'data: 1\n\n');
		expect(text).toBe('event: 1:b\ndata: 2\n\nevent: 0:a\ndata: 1\n\n');
	});

	it('goes on without a stream that is refused', async () => {
		const response = await call(['/api/tasks/stream', '/api/requests/stream'], async (path) =>
			path === '/api/tasks/stream'
				? Response.json({ success: false }, { status: 403 })
				: createSSEStream((send) => {
						send('hello', 1);
						return () => {};
					})
		);
		expect(response.status).toBe(200);
		const { text } = await readUntil(response, '1:hello\ndata: 1\n\n');
		expect(text).toContain('event: 0:live-stream-failed\ndata: {"status":403}\n\n');
	});

	it('answers with the refusal when no stream is allowed', async () => {
		const response = await call(['/api/tasks/stream'], async () =>
			Response.json({ success: false }, { status: 401 })
		);
		expect(response.status).toBe(401);
	});
});
