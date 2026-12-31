import { afterEach, describe, expect, it, vi } from 'vitest';
import { QBittorrentClient } from './QBittorrentClient';

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe('QBittorrentClient sequential download', () => {
	it.each([
		[true, 'true'],
		[false, null]
	] as const)('sends the add option only when enabled (%s)', async (enabled, expected) => {
		let addBody: FormData | undefined;
		vi.stubGlobal(
			'fetch',
			vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
				if (String(url).endsWith('/api/v2/auth/login')) {
					return new Response('Ok.', {
						status: 200,
						headers: { 'set-cookie': 'SID=test-session; path=/' }
					});
				}
				if (String(url).endsWith('/api/v2/torrents/add')) {
					addBody = init?.body as FormData;
					return new Response('Ok.', { status: 200 });
				}
				throw new Error(`Unexpected qBittorrent request: ${String(url)}`);
			})
		);

		const client = new QBittorrentClient({
			host: 'localhost',
			port: 8080,
			useSsl: false,
			sequentialDownload: enabled
		});

		await client.addDownload({
			downloadUrl: 'https://example.com/test.torrent',
			category: 'movies'
		});

		expect(addBody?.get('sequentialDownload')).toBe(expected);
	});
});

describe('QBittorrentClient add response parsing', () => {
	function stubAddResponse(body: string, status = 200): void {
		vi.stubGlobal(
			'fetch',
			vi.fn(async (url: string | URL | Request) => {
				if (String(url).endsWith('/api/v2/auth/login')) {
					return new Response('Ok.', {
						status: 200,
						headers: { 'set-cookie': 'SID=test-session; path=/' }
					});
				}
				if (String(url).endsWith('/api/v2/torrents/add')) {
					return new Response(body, { status });
				}
				throw new Error(`Unexpected qBittorrent request: ${String(url)}`);
			})
		);
	}

	function createClient(): QBittorrentClient {
		return new QBittorrentClient({
			host: 'localhost',
			port: 8080,
			useSsl: false
		});
	}

	function stubTorrent(hash: string) {
		return {
			hash,
			name: 'test',
			state: 'uploading',
			size: 0,
			progress: 0,
			dlspeed: 0,
			upspeed: 0,
			priority: 0,
			num_seeds: 0,
			num_complete: 0,
			num_leechs: 0,
			num_incomplete: 0,
			ratio: 0,
			eta: 0,
			category: 'movies',
			save_path: '/downloads',
			content_path: '/downloads/test',
			downloaded: 0,
			uploaded: 0,
			tags: ''
		};
	}

	function stubPreferences() {
		return {
			save_path: '/downloads',
			max_ratio_enabled: false,
			max_ratio: -1,
			max_seeding_time_enabled: false,
			max_seeding_time: -1,
			max_ratio_act: 0
		};
	}

	it('accepts a successful WebAPI v2.14 response containing failure_count', async () => {
		stubAddResponse(
			JSON.stringify({
				added_torrent_ids: ['3e0e520f8ac598a94539458192f71cbd01857c1e'],
				failure_count: 0,
				pending_count: 0,
				success_count: 1
			})
		);

		await expect(
			createClient().addDownload({
				downloadUrl: 'https://example.com/test.torrent',
				category: 'movies'
			})
		).resolves.toBe('3e0e520f8ac598a94539458192f71cbd01857c1e');
	});

	it('accepts a pending WebAPI v2.14 response', async () => {
		stubAddResponse(
			JSON.stringify({
				added_torrent_ids: [],
				failure_count: 0,
				pending_count: 1,
				success_count: 0
			}),
			202
		);

		await expect(
			createClient().addDownload({
				downloadUrl: 'https://example.com/test.torrent',
				category: 'movies'
			})
		).resolves.toBe('');
	});

	it('rejects a failed WebAPI v2.14 response', async () => {
		stubAddResponse(
			JSON.stringify({
				added_torrent_ids: [],
				failure_count: 1,
				pending_count: 0,
				success_count: 0
			})
		);

		await expect(
			createClient().addDownload({
				downloadUrl: 'https://example.com/test.torrent',
				category: 'movies'
			})
		).rejects.toThrow('qBittorrent rejected the torrent');
	});

	it('continues to reject the legacy Fails. response', async () => {
		stubAddResponse('Fails.');

		await expect(
			createClient().addDownload({
				downloadUrl: 'https://example.com/test.torrent',
				category: 'movies'
			})
		).rejects.toThrow('qBittorrent rejected the torrent: Fails.');
	});

	it('detects duplicate via infoHash on structured failure', async () => {
		const hash = 'abc123def456abc123def456abc123def456abc1';
		const magnetUrl = `magnet:?xt=urn:btih:${hash}&dn=test`;
		vi.stubGlobal(
			'fetch',
			vi.fn(async (url: string | URL | Request) => {
				const u = String(url);
				if (u.endsWith('/api/v2/auth/login'))
					return new Response('Ok.', {
						status: 200,
						headers: { 'set-cookie': 'SID=test-session; path=/' }
					});
				if (u.endsWith('/api/v2/torrents/add'))
					return new Response(
						JSON.stringify({
							added_torrent_ids: [],
							failure_count: 1,
							pending_count: 0,
							success_count: 0
						}),
						{ status: 200 }
					);
				if (u.includes('/api/v2/app/preferences'))
					return new Response(JSON.stringify(stubPreferences()), { status: 200 });
				if (u.includes('/api/v2/torrents/info'))
					return new Response(JSON.stringify([stubTorrent(hash)]), { status: 200 });
				throw new Error(`Unexpected request: ${u}`);
			})
		);

		const err = await createClient()
			.addDownload({ magnetUri: magnetUrl, category: 'movies' })
			.catch((e: unknown) => e);
		expect(err).toBeInstanceOf(Error);
		expect((err as { isDuplicate?: boolean }).isDuplicate).toBe(true);
	});

	it('applies forceStart using hash returned by structured add response', async () => {
		const returnedHash = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
		const setForceStartCalled: string[] = [];
		vi.stubGlobal(
			'fetch',
			vi.fn(async (url: string | URL | Request) => {
				const u = String(url);
				if (u.endsWith('/api/v2/auth/login'))
					return new Response('Ok.', {
						status: 200,
						headers: { 'set-cookie': 'SID=test-session; path=/' }
					});
				if (u.endsWith('/api/v2/torrents/add'))
					return new Response(
						JSON.stringify({
							added_torrent_ids: [returnedHash],
							failure_count: 0,
							pending_count: 0,
							success_count: 1
						}),
						{ status: 200 }
					);
				if (u.includes('/api/v2/app/preferences'))
					return new Response(JSON.stringify(stubPreferences()), { status: 200 });
				if (u.includes('/api/v2/torrents/info'))
					return new Response(JSON.stringify([stubTorrent(returnedHash)]), { status: 200 });
				if (u.includes('/api/v2/torrents/setForceStart')) {
					setForceStartCalled.push(u);
					return new Response('Ok.', { status: 200 });
				}
				throw new Error(`Unexpected request: ${u}`);
			})
		);

		await createClient().addDownload({
			downloadUrl: 'https://example.com/test.torrent',
			category: 'movies',
			priority: 'force'
		});

		expect(setForceStartCalled.length).toBe(1);
	});
});

describe('QBittorrentClient extendFileSelection', () => {
	it('marks only the additional files as wanted', async () => {
		const priorityCalls: string[] = [];

		vi.stubGlobal(
			'fetch',
			vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
				const u = String(url);
				if (u.endsWith('/api/v2/auth/login')) {
					return new Response('Ok.', {
						status: 200,
						headers: { 'set-cookie': 'SID=test-session; path=/' }
					});
				}
				if (u.includes('/api/v2/torrents/info?')) {
					return new Response(JSON.stringify([{ hash: 'abc123' }]), { status: 200 });
				}
				if (u.includes('/api/v2/torrents/files?')) {
					return new Response(
						JSON.stringify([
							{ index: 0, name: 'Show/S01E01.mkv', size: 10, priority: 0 },
							{ index: 1, name: 'Show/S01E02.mkv', size: 10, priority: 0 },
							{ index: 2, name: 'Show/S01E03.mkv', size: 10, priority: 0 }
						]),
						{ status: 200 }
					);
				}
				if (u.endsWith('/api/v2/torrents/filePrio')) {
					priorityCalls.push(String(init?.body));
					return new Response('Ok.', { status: 200 });
				}
				throw new Error(`Unexpected qBittorrent request: ${u}`);
			})
		);

		const client = new QBittorrentClient({
			host: 'localhost',
			port: 8080,
			useSsl: false
		});

		await client.extendFileSelection('abc123', { fileIndices: [1, 2] });

		expect(priorityCalls).toHaveLength(1);
		const body = new URLSearchParams(priorityCalls[0]);
		expect(body.get('priority')).toBe('1');
		expect(body.get('id')).toBe('1|2');
	});
});

describe('QBittorrentClient swarm signals', () => {
	function stubInfo(torrents: Record<string, unknown>[]) {
		vi.stubGlobal(
			'fetch',
			vi.fn(async (url: string | URL | Request) => {
				const u = String(url);
				if (u.endsWith('/api/v2/auth/login')) {
					return new Response('Ok.', {
						status: 200,
						headers: { 'set-cookie': 'SID=test-session; path=/' }
					});
				}
				if (u.includes('/api/v2/app/preferences')) {
					return new Response(JSON.stringify({ max_ratio_enabled: false }), { status: 200 });
				}
				if (u.includes('/api/v2/torrents/info')) {
					return new Response(JSON.stringify(torrents), { status: 200 });
				}
				throw new Error(`Unexpected qBittorrent request: ${u}`);
			})
		);
	}

	const base = {
		hash: 'abc',
		name: 'Some.Release',
		size: 1000,
		progress: 0.065,
		dlspeed: 0,
		upspeed: 0,
		priority: 1,
		ratio: 0,
		eta: 8640000,
		category: 'tv',
		save_path: '/downloads',
		content_path: '/downloads/Some.Release',
		added_on: 1_700_000_000,
		completion_on: 0
	};

	it('maps connected seeds, peers, availability, downloaded bytes and the private flag', async () => {
		stubInfo([
			{
				...base,
				state: 'stalledDL',
				num_seeds: 0,
				num_leechs: 2,
				availability: 0.065,
				completed: 65,
				private: true
			}
		]);
		const [d] = await new QBittorrentClient({
			host: 'localhost',
			port: 8080,
			useSsl: false
		}).getDownloads();
		expect(d).toMatchObject({
			status: 'stalled',
			connectedSeeds: 0,
			connectedPeers: 2,
			availability: 0.065,
			downloadedBytes: 65,
			isPrivate: true,
			metadataPending: false
		});
	});

	it.each([
		['queuedUP', 1, 'seeding'],
		['queuedDL', 0.5, 'queued']
	])('reports %s at progress %s as %s', async (state, progress, status) => {
		stubInfo([{ ...base, state, progress }]);
		const [d] = await new QBittorrentClient({
			host: 'localhost',
			port: 8080,
			useSsl: false
		}).getDownloads();
		expect(d).toMatchObject({ status, canMoveFiles: false, canBeRemoved: false });
	});

	it('flags a magnet that is still fetching metadata', async () => {
		stubInfo([{ ...base, size: 0, progress: 0, state: 'metaDL', num_seeds: 0, num_leechs: 0 }]);
		const [d] = await new QBittorrentClient({
			host: 'localhost',
			port: 8080,
			useSsl: false
		}).getDownloads();
		expect(d.metadataPending).toBe(true);
		expect(d.status).toBe('stalled');
	});

	it('leaves signals undefined when an older qBittorrent does not send them', async () => {
		stubInfo([{ ...base, state: 'downloading', num_seeds: 3, num_leechs: 1 }]);
		const [d] = await new QBittorrentClient({
			host: 'localhost',
			port: 8080,
			useSsl: false
		}).getDownloads();
		expect(d.availability).toBeUndefined();
		expect(d.isPrivate).toBeUndefined();
		expect(d.downloadedBytes).toBeUndefined();
		expect(d.connectedSeeds).toBe(3);
	});
});

describe('QBittorrentClient hybrid (v1 + v2) torrents', () => {
	const V1 = 'ed0d0ec4884f2cf3e39d46349ca686b91dc4d3ee';
	const V2 = 'e847b9c4d488846abdd8a78ce819f3e3a0aca9caa18eeda780f7d47686aeacb1';
	// qBittorrent addresses v2 and hybrid torrents by the truncated v2 hash.
	const ID = V2.slice(0, 40);

	const FILES = [{ index: 0, name: 'movie.mkv', size: 10, priority: 1 }];

	/** Answers like qBittorrent: only the torrent ID is known, and actions on other hashes still return OK. */
	function stubQBittorrent(torrents: { hash: string; infohash_v1?: string }[]) {
		const state = { lists: 0, failInfo: false, posts: [] as URLSearchParams[] };
		vi.stubGlobal(
			'fetch',
			vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
				const url = new URL(String(input));
				const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
				const known = (hash: string | null) => torrents.some((t) => t.hash === hash);
				switch (url.pathname) {
					case '/api/v2/auth/login':
						return new Response('Ok.', {
							status: 200,
							headers: { 'set-cookie': 'SID=test-session; path=/' }
						});
					case '/api/v2/app/preferences':
					case '/api/v2/torrents/categories':
						return json({});
					case '/api/v2/torrents/createCategory':
						return new Response('', { status: 200 });
					case '/api/v2/torrents/info': {
						if (state.failInfo) return new Response('', { status: 500 });
						const wanted = url.searchParams.get('hashes');
						if (!wanted) state.lists++;
						return json(torrents.filter((t) => !wanted || t.hash === wanted));
					}
					case '/api/v2/torrents/files':
						return known(url.searchParams.get('hash'))
							? json(FILES)
							: new Response('', { status: 404 });
				}
				state.posts.push(new URLSearchParams(String(init?.body)));
				return new Response('Ok.', { status: 200 });
			})
		);
		return state;
	}

	const createClient = () =>
		new QBittorrentClient({ host: 'localhost', port: 8080, useSsl: false });

	it('reports the v1 hash, which is the one releases are grabbed by', async () => {
		stubQBittorrent([{ hash: ID, infohash_v1: V1 }]);
		const [download] = await createClient().getDownloads();
		expect(download).toMatchObject({ id: V1, hash: V1, clientHash: ID });
	});

	it('keeps the qBittorrent ID for v2-only torrents', async () => {
		stubQBittorrent([{ hash: ID, infohash_v1: '' }]);
		const [download] = await createClient().getDownloads();
		expect(download).toMatchObject({ hash: ID, clientHash: undefined });
	});

	it.each([V1, ID])('finds the torrent by %s', async (hash) => {
		stubQBittorrent([{ hash: ID, infohash_v1: V1 }]);
		expect((await createClient().getDownload(hash))?.hash).toBe(V1);
	});

	it('fetches the full list once for lookups made close together', async () => {
		const state = stubQBittorrent([{ hash: ID, infohash_v1: V1 }]);
		const client = createClient();
		await client.getDownload('0'.repeat(40));
		await client.getDownload('1'.repeat(40));
		await client.getDownload(V1);
		expect(state.lists).toBe(1);
	});

	it('recognises a torrent that is already in the client', async () => {
		stubQBittorrent([{ hash: ID, infohash_v1: V1 }]);
		await expect(
			createClient().addDownload({ magnetUri: `magnet:?xt=urn:btih:${V1}`, category: 'movies' })
		).rejects.toMatchObject({ isDuplicate: true });
	});

	it.each<[string, (client: QBittorrentClient) => Promise<unknown>]>([
		['remove', (c) => c.removeDownload(V1, true)],
		['pause', (c) => c.pauseDownload(V1)],
		['resume', (c) => c.resumeDownload(V1)],
		['force start', (c) => c.setForceStart(V1, true)],
		['imported category', (c) => c.markItemAsImported(V1, 'done')],
		['seeding limits', (c) => c.setSeedingConfig(V1, { ratioLimit: 1 })],
		['file priority', (c) => c.excludeFiles(V1, [0])]
	])('addresses the torrent by its qBittorrent ID: %s', async (_action, act) => {
		const state = stubQBittorrent([{ hash: ID, infohash_v1: V1 }]);
		await act(createClient());
		expect(state.posts.map((body) => body.get('hashes') ?? body.get('hash'))).toEqual([ID]);
	});

	it('lists the files by the v1 hash', async () => {
		stubQBittorrent([{ hash: ID, infohash_v1: V1 }]);
		expect(await createClient().getFiles(V1)).toHaveLength(1);
	});

	it('follows a magnet that changes ID after the last poll', async () => {
		const torrent = { hash: V1, infohash_v1: V1 };
		const state = stubQBittorrent([torrent]);
		const client = createClient();
		await client.getDownloads();

		torrent.hash = ID;
		await client.removeDownload(V1, true);
		expect(state.posts[0].get('hashes')).toBe(ID);
		expect((await client.getDownloads())[0].hash).toBe(V1);
	});

	it('can add a torrent again right after removing it', async () => {
		const torrents = [{ hash: ID, infohash_v1: V1 }];
		stubQBittorrent(torrents);
		const client = createClient();
		await client.removeDownload(V1, true);
		torrents.pop();
		await expect(
			client.addDownload({ magnetUri: `magnet:?xt=urn:btih:${V1}`, category: 'movies' })
		).resolves.toBe(V1);
	});

	it('fails an action instead of guessing the ID when the lookup fails', async () => {
		const state = stubQBittorrent([{ hash: ID, infohash_v1: V1 }]);
		state.failInfo = true;
		await expect(createClient().removeDownload(V1, true)).rejects.toThrow();
		expect(state.posts).toHaveLength(0);
	});
});
