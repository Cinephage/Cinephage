import { afterEach, describe, expect, it, vi } from 'vitest';
import { SlskdClient, isStalledInPeerQueue, mapTransferState } from './SlskdClient';
import type { SlskdBatch, SlskdTransfer } from './api';

const CONFIG = {
	host: 'slskd.local',
	port: 5030,
	useSsl: false,
	apiKey: 'test-key',
	downloadPathRemote: '/data/downloads'
} as const;

function transfer(overrides: Partial<SlskdTransfer> = {}): SlskdTransfer {
	return {
		id: 'transfer-1',
		batchId: 'batch-1',
		username: 'peer',
		filename: 'Music\\Artist - Album\\01 - One.flac',
		size: 1000,
		state: 'Completed, Succeeded',
		bytesTransferred: 1000,
		percentComplete: 100,
		...overrides
	};
}

function batch(overrides: Partial<SlskdBatch> = {}): SlskdBatch {
	return {
		id: 'batch-1',
		username: 'peer',
		transfers: [transfer()],
		options: { destination: 'Artist - Album' },
		...overrides
	};
}

type FetchCall = { url: string; init?: RequestInit };

function stubFetch(handler: (call: FetchCall) => Response): FetchCall[] {
	const calls: FetchCall[] = [];
	vi.stubGlobal(
		'fetch',
		vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
			const call = { url: String(url), init };
			calls.push(call);
			return handler(call);
		})
	);
	return calls;
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe('mapTransferState', () => {
	it('reports a batch as completed only when every transfer succeeded', () => {
		expect(mapTransferState(batch())).toBe('completed');
		expect(
			mapTransferState(
				batch({
					transfers: [
						transfer({ state: 'Completed, Succeeded' }),
						transfer({ id: 'transfer-2', state: 'Completed, Errored' })
					]
				})
			)
		).toBe('error');
	});

	it('reports a peer queue as queued and a live transfer as downloading', () => {
		expect(mapTransferState(batch({ transfers: [transfer({ state: 'Queued, Remotely' })] }))).toBe(
			'queued'
		);
		expect(
			mapTransferState(
				batch({
					transfers: [transfer({ state: 'InProgress', bytesTransferred: 500, percentComplete: 50 })]
				})
			)
		).toBe('downloading');
	});

	it('reports a failed transfer as an error even when others finished', () => {
		expect(
			mapTransferState(
				batch({
					transfers: [
						transfer({ state: 'Completed, Succeeded' }),
						transfer({ id: 'transfer-2', state: 'Failed, Errored' })
					]
				})
			)
		).toBe('error');
	});
});

describe('SlskdClient connection', () => {
	it('reports a logged-in server as a healthy connection', async () => {
		stubFetch(() =>
			Response.json({
				version: { current: '0.26.2.0' },
				server: { isLoggedIn: true, state: 'Connected, LoggedIn' }
			})
		);
		const result = await new SlskdClient(CONFIG).test();
		expect(result.success).toBe(true);
		expect(result.details?.version).toBe('0.26.2.0');
	});

	it('fails the test when slskd is running but has no Soulseek session', async () => {
		stubFetch(() =>
			Response.json({
				version: { current: '0.26.2.0' },
				server: { isLoggedIn: false, state: 'Disconnected' }
			})
		);
		const result = await new SlskdClient(CONFIG).test();
		expect(result.success).toBe(false);
		expect(result.error).toContain('not logged in');
	});
});

describe('SlskdClient downloads', () => {
	it('refuses to add a download that is not a Soulseek request', async () => {
		await expect(
			new SlskdClient(CONFIG).addDownload({
				magnetUri: 'magnet:?xt=urn:btih:abc',
				category: 'Music'
			})
		).rejects.toThrow(/Soulseek peer/);
	});

	it('requests one batch for the whole album and returns its id', async () => {
		const calls = stubFetch(() =>
			Response.json({ batch: { id: 'batch-42', username: 'peer', transfers: [] } })
		);
		const client = new SlskdClient(CONFIG);

		const id = await client.addDownload({
			category: 'Artist - Album',
			soulseek: {
				username: 'peer',
				files: [{ filename: 'Music\\Album\\01 - One.flac', size: 1000 }],
				destination: 'Artist - Album'
			}
		});

		expect(id).toBe('batch-42');
		expect(calls[0].url).toBe('http://slskd.local:5030/api/v0/transfers/downloads/batches');
		const body = JSON.parse(String(calls[0].init?.body));
		expect(body.username).toBe('peer');
		expect(body.files).toEqual([{ filename: 'Music\\Album\\01 - One.flac', size: 1000 }]);
		expect(body.options.destination).toBe('Artist - Album');
	});

	it('locates a completed batch under the mapped remote downloads path', async () => {
		stubFetch(() =>
			Response.json(
				batch({
					transfers: [
						transfer({ size: 1000, bytesTransferred: 1000 }),
						transfer({ id: 'transfer-2', size: 3000, bytesTransferred: 3000 })
					]
				})
			)
		);

		const download = await new SlskdClient(CONFIG).getDownload('batch-1');
		expect(download?.progress).toBe(1);
		expect(download?.size).toBe(4000);
		expect(download?.status).toBe('completed');
		// The album folder is the destination; the importer reads that folder.
		expect(download?.contentPath).toBe('/data/downloads/Artist - Album');
		expect(download?.canMoveFiles).toBe(true);
	});

	it('reports progress as the byte-weighted share of the batch', async () => {
		stubFetch(() =>
			Response.json(
				batch({
					transfers: [
						transfer({ size: 1000, bytesTransferred: 1000, state: 'Completed, Succeeded' }),
						transfer({
							id: 'transfer-2',
							size: 3000,
							bytesTransferred: 0,
							percentComplete: 0,
							state: 'Queued, Remotely'
						})
					]
				})
			)
		);

		const download = await new SlskdClient(CONFIG).getDownload('batch-1');
		expect(download?.progress).toBe(0.25);
		expect(download?.status).toBe('queued');
	});

	it('answers null when the batch is gone instead of throwing', async () => {
		stubFetch(() => new Response('', { status: 404 }));
		expect(await new SlskdClient(CONFIG).getDownload('missing')).toBeNull();
	});

	it('cancels every transfer of a batch when removing the download', async () => {
		const calls = stubFetch(({ url }) => {
			if (url.includes('/batches/')) return Response.json(batch());
			return new Response('', { status: 204 });
		});

		await new SlskdClient(CONFIG).removeDownload('batch-1', true);

		const deletes = calls.filter((call) => call.init?.method === 'DELETE');
		expect(deletes).toHaveLength(1);
		expect(deletes[0].url).toBe(
			'http://slskd.local:5030/api/v0/transfers/downloads/peer/transfer-1?remove=true'
		);
	});

	it('retries a batch by asking for the same files again, under a new batch', async () => {
		const calls = stubFetch(({ url }) => {
			if (url.includes('/batches/')) return Response.json(batch());
			return Response.json({ batch: { id: 'batch-99', username: 'peer', transfers: [] } });
		});

		const retriedId = await new SlskdClient(CONFIG).retryDownload('batch-1');

		expect(retriedId).toBe('batch-99');
		const post = calls.find((call) => call.init?.method === 'POST');
		const body = JSON.parse(String(post?.init?.body));
		expect(body.username).toBe('peer');
		expect(body.files).toEqual([{ filename: 'Music\\Artist - Album\\01 - One.flac', size: 1000 }]);
		expect(body.options.destination).toBe('Artist - Album');
	});

	it('answers undefined when there is nothing left to retry', async () => {
		stubFetch(() => new Response('', { status: 404 }));
		expect(await new SlskdClient(CONFIG).retryDownload('gone')).toBeUndefined();
	});

	it('says plainly that Soulseek cannot pause a transfer', async () => {
		const client = new SlskdClient(CONFIG);
		await expect(client.pauseDownload()).rejects.toThrow(/cannot be paused/);
		await expect(client.resumeDownload()).rejects.toThrow(/cannot be resumed/);
	});

	it('refuses a save path it does not know, rather than inventing one', async () => {
		await expect(
			new SlskdClient({ ...CONFIG, downloadPathRemote: null }).getDefaultSavePath()
		).rejects.toThrow(/remote downloads path/);
	});
});

describe('isStalledInPeerQueue', () => {
	const now = Date.parse('2026-12-11T22:00:00Z');
	const aged = new Date(now - 2 * 60 * 60 * 1000).toISOString();
	const fresh = new Date(now - 60_000).toISOString();

	it('calls a peer queue that has not moved in the patience window a stall', () => {
		expect(
			isStalledInPeerQueue(
				batch({
					transfers: [
						transfer({
							state: 'Queued, Remotely',
							enqueuedAt: aged,
							bytesTransferred: 0,
							percentComplete: 0
						})
					]
				}),
				now
			)
		).toBe(true);
	});

	it('does not call a fresh queue entry a stall', () => {
		expect(
			isStalledInPeerQueue(
				batch({
					transfers: [
						transfer({
							state: 'Queued, Remotely',
							enqueuedAt: fresh,
							bytesTransferred: 0,
							percentComplete: 0
						})
					]
				}),
				now
			)
		).toBe(false);
	});

	it('is not a stall once bytes have moved', () => {
		expect(
			isStalledInPeerQueue(
				batch({
					transfers: [
						transfer({ state: 'Queued, Remotely', enqueuedAt: aged, bytesTransferred: 10 })
					]
				}),
				now
			)
		).toBe(false);
	});

	it('is never a stall for a finished or live transfer', () => {
		expect(isStalledInPeerQueue(batch(), now)).toBe(false);
		expect(
			isStalledInPeerQueue(
				batch({
					transfers: [transfer({ state: 'InProgress', enqueuedAt: aged, percentComplete: 40 })]
				}),
				now
			)
		).toBe(false);
	});
});

describe('SlskdClient stalled reporting', () => {
	it('reports a dead peer queue as stalled, with the reason on the row', async () => {
		const aged = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
		stubFetch(() =>
			Response.json(
				batch({
					transfers: [
						transfer({
							state: 'Queued, Remotely',
							enqueuedAt: aged,
							bytesTransferred: 0,
							percentComplete: 0
						})
					]
				})
			)
		);

		const download = await new SlskdClient(CONFIG).getDownload('batch-1');
		expect(download?.status).toBe('stalled');
		expect(download?.errorMessage).toContain('no movement');
	});
});
