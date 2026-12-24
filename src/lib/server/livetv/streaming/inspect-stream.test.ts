import { describe, expect, it } from 'vitest';
import { unhandledRejectionsDuring } from '../../../../test/unhandled-rejections';
import { readPlaylist } from './inspect-stream';

/** A body that breaks when its request is aborted, as the one of `fetch` does. */
function silentBody(signal: AbortSignal): ReadableStream<Uint8Array> {
	return new ReadableStream({
		start(controller) {
			signal.addEventListener('abort', () => controller.error(signal.reason));
		}
	});
}

describe('readPlaylist', () => {
	it('fails without leaving a rejection behind when it is aborted', async () => {
		const request = new AbortController();
		const reading = readPlaylist(silentBody(request.signal), request.signal);

		const unhandled = await unhandledRejectionsDuring(async () => {
			request.abort(new Error('viewer left'));
			await expect(reading).rejects.toThrow('viewer left');
		});

		expect(unhandled).toEqual([]);
	});
});
