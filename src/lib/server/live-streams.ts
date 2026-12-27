/**
 * Joins several of the app's own event streams into one response, for
 * `GET /api/live`. See src/lib/sse/live-source.ts for the reason.
 */

import { LIVE_STREAM_FAILED } from '#lib/sse/live-paths.js';

/**
 * Every event keeps its data and gets the position of its stream in front of
 * its name: `status` of the second stream becomes `1:status`.
 *
 * A stream that was refused, or that ends, is announced to the client with
 * {@link LIVE_STREAM_FAILED}; the others go on.
 */
export function joinEventStreams(responses: Response[]): ReadableStream<Uint8Array> {
	const encoder = new TextEncoder();
	const readers: ReadableStreamDefaultReader<Uint8Array>[] = [];
	let cancelled = false;

	return new ReadableStream<Uint8Array>({
		start(controller) {
			const write = (text: string) => {
				if (!cancelled) controller.enqueue(encoder.encode(text));
			};

			const forward = async (response: Response, index: number) => {
				if (response.ok && response.body) {
					const reader = response.body.getReader();
					readers.push(reader);
					const decoder = new TextDecoder();
					let pending = '';
					try {
						for (;;) {
							const { done, value } = await reader.read();
							if (done) break;
							pending += decoder.decode(value, { stream: true });
							// Only whole events: another stream may write in between.
							const end = pending.lastIndexOf('\n\n');
							if (end === -1) continue;
							write(pending.slice(0, end + 2).replace(/^event: /gm, `event: ${index}:`));
							pending = pending.slice(end + 2);
						}
					} catch {
						// Announced below, like a stream that ended.
					}
				} else {
					await response.body?.cancel().catch(() => undefined);
				}
				write(`event: ${index}:${LIVE_STREAM_FAILED}\ndata: {"status":${response.status}}\n\n`);
			};

			responses.forEach((response, index) => void forward(response, index));
		},
		cancel() {
			cancelled = true;
			for (const reader of readers) void reader.cancel().catch(() => undefined);
		}
	});
}
