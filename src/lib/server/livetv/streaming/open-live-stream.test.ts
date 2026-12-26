/** Tests which source a live stream is opened on, with the provider's server and the lineup real. */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, destroyTestDb, type TestDatabase } from '../../../../test/db-helper';
import {
	channelLineupBackups,
	channelLineupItems,
	livetvAccounts,
	livetvChannels
} from '#lib/server/db/schema.js';
import { ExternalServiceError } from '#lib/errors/index.js';
import {
	isWorthRetrying,
	openLiveContent,
	openLiveStream,
	portalRefusesHls
} from './open-live-stream';
import { ProviderBusyError } from './provider-busy';
import { getLiveTvStreamService } from './LiveTvStreamService';
import { getStreamUrlCache } from './StreamUrlCache';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	},
	initializeDatabase: vi.fn().mockResolvedValue(undefined)
}));

vi.mock('#lib/server/http/ssrf-protection.js', () => ({
	resolveAndValidateUrl: vi.fn().mockResolvedValue({ safe: true }),
	isPrivateLanIpv4: () => false,
	fetchWithTimeout: vi.fn(async (url: string, init?: RequestInit) => {
		const {
			trustedPrivateOrigin: _trusted,
			allowPrivateLan: _lan,
			...rest
		} = (init ?? {}) as RequestInit & { trustedPrivateOrigin?: string; allowPrivateLan?: boolean };
		return fetch(url, rest);
	}),
	UnsafeUrlError: class UnsafeUrlError extends Error {}
}));

let provider: Server;
let base = '';
/** What each path answers: a status, or nothing at all. */
const answers = new Map<string, number | 'silent' | 'reset'>();
/** What each path sends, a playlist without a segment unless said otherwise. */
const bodies = new Map<string, string>();
let retryAfter = '';
const requests: string[] = [];

beforeAll(async () => {
	provider = createServer((request, response) => {
		const path = request.url ?? '';
		requests.push(path);
		const answer = answers.get(path) ?? 200;
		if (answer === 'silent') return;
		if (answer === 'reset') {
			request.socket.destroy();
			return;
		}
		response.writeHead(answer, {
			'Content-Type': bodies.get(path)?.startsWith('<')
				? 'text/html'
				: 'application/vnd.apple.mpegurl',
			...(answer === 429 && retryAfter ? { 'Retry-After': retryAfter } : {})
		});
		response.end(bodies.get(path) ?? `#EXTM3U\n# ${path}\n`);
	});
	await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
	base = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;
});

afterAll(async () => {
	provider.closeAllConnections();
	await new Promise((resolve) => provider.close(resolve));
	destroyTestDb(testDb);
});

function addChannel(id: string, name: string, accountId = 'acc-1') {
	testDb.db
		.insert(livetvChannels)
		.values({
			id,
			accountId,
			providerType: 'm3u',
			externalId: id,
			name,
			m3uData: { url: `${base}/${id}` }
		})
		.run();
}

function addBackup(channelId: string, priority: number, accountId = 'acc-2') {
	testDb.db
		.insert(channelLineupBackups)
		.values({ lineupItemId: 'item', accountId, channelId, priority })
		.run();
}

let now = Date.now();

beforeEach(() => {
	for (const id of ['acc-1', 'acc-2']) {
		testDb.db.insert(livetvAccounts).values({ id, name: id, providerType: 'm3u' }).run();
	}
	addChannel('other', 'FR| AAA');
	addChannel('main', 'FR| TF1 HD');
	testDb.db
		.insert(channelLineupItems)
		.values({ id: 'item', accountId: 'acc-1', channelId: 'main', position: 1, channelNumber: 1 })
		.run();
	// The service remembers the last source for a while: each test comes much later.
	now += 60 * 60_000;
	vi.spyOn(Date, 'now').mockImplementation(() => now);
	getStreamUrlCache().clear();
	requests.length = 0;
	answers.clear();
	bodies.clear();
	retryAfter = '';
});

afterEach(() => {
	vi.restoreAllMocks();
	testDb.db.delete(livetvAccounts).run();
});

const opened = async () => {
	const { response, resolved } = await openLiveStream('item', 'hls');
	await response.body?.cancel();
	return resolved.channelId;
};

describe('openLiveStream', () => {
	it('opens the channel itself when it answers', async () => {
		addChannel('backup', 'TF1', 'acc-2');
		addBackup('backup', 1);

		await expect(opened()).resolves.toBe('main');
		expect(requests).toEqual(['/main']);
	});

	it('goes to the backups in their order when the stream is not there', async () => {
		addChannel('second', 'TF1 b', 'acc-2');
		addChannel('first', 'TF1 a', 'acc-2');
		addBackup('second', 2);
		addBackup('first', 1);
		answers.set('/main', 404);
		answers.set('/first', 410);

		await expect(opened()).resolves.toBe('second');
		expect(requests).toEqual(['/main', '/first', '/second']);
	});

	it('asks once more when the connection breaks', async () => {
		addChannel('backup', 'TF1', 'acc-2');
		addBackup('backup', 1);
		answers.set('/main', 'reset');

		await expect(opened()).resolves.toBe('backup');
		expect(requests).toEqual(['/main', '/main', '/backup']);
	});

	it('asks once more before it gives up a source that is busy', async () => {
		addChannel('backup', 'TF1', 'acc-2');
		addBackup('backup', 1);
		answers.set('/main', 503);

		await expect(opened()).resolves.toBe('backup');
		expect(requests).toEqual(['/main', '/main', '/backup']);
	});

	it('takes the same channel in another quality, never another channel', async () => {
		addChannel('fhd', 'FR| TF1 FHD');
		addChannel('german', 'DE| TF1 HD');
		addChannel('series', 'FR| TF1 Séries Films HD');
		answers.set('/main', 404);

		await expect(opened()).resolves.toBe('fhd');

		answers.set('/fhd', 404);
		await expect(openLiveStream('item', 'hls')).rejects.toThrow('Upstream error: 404');
		expect(requests).not.toContain('/other');
		expect(requests).not.toContain('/german');
		expect(requests).not.toContain('/series');
	});

	it('prefers the backups the user picked to another listing', async () => {
		addChannel('fhd', 'FR| TF1 FHD');
		addChannel('backup', 'TF1', 'acc-2');
		addBackup('backup', 1);
		answers.set('/main', 404);

		await expect(opened()).resolves.toBe('backup');
	});

	it('stays on the source that plays, and starts over once the viewers left', async () => {
		addChannel('fhd', 'FR| TF1 FHD');
		answers.set('/main', 404);
		await expect(opened()).resolves.toBe('fhd');
		requests.length = 0;

		now += 5_000;
		answers.delete('/main');
		await expect(opened()).resolves.toBe('fhd');
		expect(requests).toEqual(['/fhd']);

		now += 61_000;
		await expect(opened()).resolves.toBe('main');
	});

	it('comes back to the channel when the backup dies while it plays', async () => {
		addChannel('backup', 'TF1', 'acc-2');
		addBackup('backup', 1);
		answers.set('/main', 404);
		await expect(opened()).resolves.toBe('backup');

		answers.delete('/main');
		answers.set('/backup', 404);
		await expect(opened()).resolves.toBe('main');
	});

	it('reports what the first source answered when none is left', async () => {
		addChannel('backup', 'TF1', 'acc-2');
		addBackup('backup', 1);
		answers.set('/main', 403);
		answers.set('/backup', 404);

		await expect(openLiveStream('item', 'hls')).rejects.toMatchObject({ statusCode: 403 });
	});

	it('stops looking when the viewer leaves', async () => {
		addChannel('backup', 'TF1', 'acc-2');
		addBackup('backup', 1);
		answers.set('/main', 'silent');
		const viewer = new AbortController();

		const pending = openLiveStream('item', 'hls', viewer.signal);
		await vi.waitFor(() => expect(requests).toEqual(['/main']));
		viewer.abort();

		await expect(pending).rejects.toThrow();
		expect(requests).toEqual(['/main']);
	});

	it('gives up a source that never answers', async () => {
		addChannel('backup', 'TF1', 'acc-2');
		addBackup('backup', 1);
		answers.set('/main', 'silent');
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		try {
			const pending = opened();
			await vi.waitFor(() => expect(requests).toEqual(['/main']), { interval: 1 });
			await vi.advanceTimersByTimeAsync(6_000);
			await expect(pending).resolves.toBe('backup');
		} finally {
			vi.useRealTimers();
		}
	});

	it('gives a slow source the time it needs when its backup is dead', async () => {
		addChannel('backup', 'TF1', 'acc-2');
		addBackup('backup', 1);
		answers.set('/main', 'silent');
		answers.set('/backup', 404);
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		try {
			const pending = opened();
			await vi.waitFor(() => expect(requests).toEqual(['/main']), { interval: 1 });
			await vi.advanceTimersByTimeAsync(6_000);
			await vi.waitFor(() => expect(requests).toEqual(['/main', '/backup', '/main']), {
				interval: 1
			});
			await vi.advanceTimersByTimeAsync(14_000);
			expect(requests).toHaveLength(3);
			const failure = expect(pending).rejects.toThrow('No answer within 6 seconds');
			await vi.advanceTimersByTimeAsync(1_000);
			await failure;
		} finally {
			vi.useRealTimers();
		}
	});

	it('comes back to a busy provider when it said to', async () => {
		answers.set('/main', 429);
		retryAfter = '12';
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		try {
			const pending = opened();
			await vi.waitFor(() => expect(requests).toEqual(['/main']), { interval: 1 });
			await vi.advanceTimersByTimeAsync(11_000);
			expect(requests).toEqual(['/main']);
			answers.delete('/main');
			await vi.advanceTimersByTimeAsync(1_000);
			await expect(pending).resolves.toBe('main');
			expect(requests).toEqual(['/main', '/main']);
		} finally {
			vi.useRealTimers();
		}
	});

	it('plays the backup of a busy provider at once', async () => {
		addChannel('backup', 'TF1', 'acc-2');
		addBackup('backup', 1);
		answers.set('/main', 429);
		retryAfter = '12';

		await expect(opened()).resolves.toBe('backup');
		expect(requests).toEqual(['/main', '/backup']);
	});

	it('does not wait for a provider that is busy for long', async () => {
		answers.set('/main', 429);
		retryAfter = '45';

		await expect(openLiveStream('item', 'hls')).rejects.toMatchObject({
			statusCode: 429,
			retryAfterMs: 45_000
		});
		expect(requests).toEqual(['/main']);
	});

	it('waits longer for the only source', async () => {
		answers.set('/main', 'silent');
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		try {
			const pending = opened();
			const failure = expect(pending).rejects.toThrow('No answer within 15 seconds');
			await vi.waitFor(() => expect(requests).toEqual(['/main']), { interval: 1 });
			await vi.advanceTimersByTimeAsync(15_000);
			await failure;
		} finally {
			vi.useRealTimers();
		}
	});

	it('leaves a stuck channel for another source, if there is one', async () => {
		const { resolved, response } = await openLiveStream(
			'item',
			'hls',
			undefined,
			new Set(['main'])
		);
		await response.body?.cancel();
		expect(resolved.channelId).toBe('main');

		addChannel('backup', 'TF1', 'acc-2');
		addBackup('backup', 1);
		const other = await openLiveStream('item', 'hls', undefined, new Set(['main']));
		await other.response.body?.cancel();
		expect(other.resolved.channelId).toBe('backup');
	});

	it('counts the changes to another source', async () => {
		addChannel('backup', 'TF1', 'acc-2');
		addBackup('backup', 1);
		answers.set('/main', 404);
		const before = getLiveTvStreamService().getMetrics().failovers;
		await opened();
		await opened();
		expect(getLiveTvStreamService().getMetrics().failovers).toBe(before + 1);
	});
});

describe('openLiveContent', () => {
	const segments = '#EXTM3U\n#EXTINF:4,\nseg-1.ts\n';

	it.each([
		['a page', '<html>No such channel</html>', ['/main', '/backup']],
		['an empty body', '', ['/main', '/backup']],
		['a playlist without a segment', '#EXTM3U\n', ['/main', '/main', '/backup']]
	])('goes to the backup when the source sends %s', async (_what, body, asked) => {
		addChannel('backup', 'TF1', 'acc-2');
		addBackup('backup', 1);
		bodies.set('/main', body);
		bodies.set('/backup', segments);

		const content = await openLiveContent('item');
		expect(content.resolved.channelId).toBe('backup');
		expect(content.playlist).toBe(segments);
		expect(requests).toEqual(asked);
	});

	it('waits for the first segment of a source that just starts', async () => {
		bodies.set('/main', '#EXTM3U\n');
		const pending = openLiveContent('item');
		await vi.waitFor(() => expect(requests).toEqual(['/main']));
		bodies.set('/main', segments);
		await expect(pending).resolves.toMatchObject({ playlist: segments });
	});

	it('says so when the only source sends a page', async () => {
		bodies.set('/main', '<html>No such channel</html>');
		await expect(openLiveContent('item')).rejects.toThrow('answered without a stream');
	});
});

const answer = (service: string, status: number) =>
	new ExternalServiceError(service, `Upstream error: ${status}`, status);

describe('isWorthRetrying', () => {
	it.each([
		['m3u', 503, true],
		['m3u', 404, false],
		['stalker', 404, true],
		['cinephage-live', 403, true],
		['cinephage-live', 502, false]
	])('%s answering %i: %s', (service, status, worth) => {
		expect(isWorthRetrying(answer(service, status), service)).toBe(worth);
	});

	it('is not about a provider that asked to wait', () => {
		expect(isWorthRetrying(new ProviderBusyError('m3u', 5_000), 'm3u')).toBe(false);
	});
});

describe('portalRefusesHls', () => {
	it('is about portals that reject the playlist itself', () => {
		expect(portalRefusesHls(answer('stalker', 406))).toBe(true);
		expect(portalRefusesHls(answer('stalker', 404))).toBe(false);
		expect(portalRefusesHls(answer('stalker', 502))).toBe(false);
		expect(portalRefusesHls(answer('m3u', 406))).toBe(false);
		expect(portalRefusesHls(new Error('fetch failed'))).toBe(false);
	});
});
