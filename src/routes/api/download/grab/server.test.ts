/**
 * Search answer to grab, through the real routes, GrabService and
 * UsenetHandler. Only the indexer, the download client and the queue writer
 * are fakes, so what they receive is what would leave the server.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, destroyTestDb, type TestDatabase } from '../../../../test/db-helper.js';
import { api } from '../../../../test/api-helper.js';
import { eq } from 'drizzle-orm';
import { downloadHistory, movies } from '#lib/server/db/schema.js';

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

vi.mock('#lib/server/quality/QualityFilter.js', () => {
	const fake = {
		getProfile: async () => null,
		getScoringProfile: async () => null,
		getDefaultScoringProfile: async () => ({
			id: 'balanced',
			name: 'Balanced',
			upgradesAllowed: true,
			formatScores: {},
			allowedProtocols: ['usenet', 'streaming']
		}),
		calculateEnhancedScore: () => ({
			scoringResult: {
				totalScore: 100,
				matchedFormats: [],
				breakdown: {},
				meetsMinimum: true,
				isBanned: false,
				bannedReasons: [],
				sizeRejected: false,
				protocolRejected: false
			}
		})
	};
	return {
		qualityFilter: fake,
		QualityFilter: class {
			constructor() {
				return fake;
			}
		}
	};
});

const { search, addDownload, addToQueue } = vi.hoisted(() => ({
	search: vi.fn(),
	addDownload: vi.fn(),
	addToQueue: vi.fn()
}));

// Has no downloadTorrent, so the handler hands the link to the client itself.
const indexer = {
	// Nothing may copy this into a link a caller sent.
	settings: { apikey: 'CONFIGKEY' }
};

vi.mock('#lib/server/indexers/IndexerManager.js', () => ({
	getIndexerManager: async () => ({
		search,
		searchEnhanced: search,
		getIndexers: async () => [{ id: 'idx-1', name: 'Example' }],
		getIndexerInstance: async () => indexer,
		getDefinitionCapabilities: () => undefined
	})
}));
vi.mock('#lib/server/indexers/search/availability.js', () => ({
	evaluateIndexerSearchAvailability: () => ({ ok: true })
}));
vi.mock('#lib/server/indexers/search/profile-indexer-filter.js', () => ({
	resolveProfileSearchScope: async () => ({ allowedIndexerIds: null })
}));

vi.mock('#lib/server/downloadClients/DownloadClientManager.js', () => ({
	getDownloadClientManager: () => ({
		getClientForProtocol: async () => ({
			client: { id: 'client-1', name: 'SAB', implementation: 'sabnzbd' },
			instance: { addDownload }
		}),
		getEnabledClients: async () => []
	})
}));
vi.mock('#lib/server/downloadClients/monitoring/index.js', () => ({
	downloadMonitor: { addToQueue }
}));

const { GET: searchRoute } = await import('../../search/+server.js');
const { POST } = await import('./+server.js');
const { grabService } = await import('#lib/server/downloads/GrabService.js');
const { searchReleasesForMovie, grabRelease } = await import('#lib/server/arr/release.js');
const { pushRelease } = await import('#lib/server/arr/releasePush.js');
const { getOrAssignArrId } = await import('#lib/server/arr/ArrIdMappingService.js');
const { StreamingHandler } = await import('#lib/server/downloads/handlers/StreamingHandler.js');

const DOWNLOAD = 'https://indexer.example/getnzb/abc.nzb&i=1&r=RSSKEY';
const DETAILS = 'https://indexer.example/details?id=abc&authkey=THIRDPARTY';

function result(overrides: Record<string, unknown> = {}) {
	return {
		title: 'Some.Movie.2024.1080p.WEB-DL-GRP',
		guid: DOWNLOAD,
		downloadUrl: DOWNLOAD,
		commentsUrl: DETAILS,
		indexerId: 'idx-1',
		indexerName: 'Example',
		protocol: 'usenet',
		size: 1000,
		publishDate: new Date('2026-01-01T00:00:00Z'),
		categories: [2000],
		...overrides
	};
}

async function searchFor(...releases: ReturnType<typeof result>[]) {
	search.mockResolvedValue({ releases, totalResults: releases.length, indexerResults: [] });
	const { data } = await api.get<{ releases: ReturnType<typeof result>[] }>(searchRoute, {
		url: 'http://localhost/api/search?q=some&searchType=basic',
		auth: 'admin'
	});
	return data.releases;
}

function grab(release: Record<string, unknown>) {
	return api.post(
		POST,
		{ ...release, publishDate: undefined, mediaType: 'movie', movieId: 'm1' },
		{ auth: 'admin' }
	);
}

const sentOut = () => JSON.stringify([addDownload.mock.calls, addToQueue.mock.calls]);

describe('POST /api/download/grab with redacted links', () => {
	afterAll(() => destroyTestDb(testDb));

	beforeEach(() => {
		testDb.sqlite.exec(
			'DELETE FROM acquisition_reservations; DELETE FROM acquisition_intents; DELETE FROM movies;'
		);
		testDb.db.insert(movies).values({ id: 'm1', tmdbId: 1, title: 'Some Movie', path: 'x' }).run();
		addDownload.mockReset().mockResolvedValue('nzo-1');
		addToQueue.mockReset().mockResolvedValue({ id: 'queue-1' });
	});

	it('grabs a search result with the real link, whatever its key is', async () => {
		const [shown] = await searchFor(result());
		expect(JSON.stringify(shown)).not.toMatch(/RSSKEY|THIRDPARTY/);
		const spy = vi.spyOn(grabService, 'grab');

		const { status } = await grab(shown);

		expect(status).toBe(200);
		expect(addDownload.mock.calls[0][0].downloadUrl).toBe(DOWNLOAD);
		expect(addToQueue.mock.calls[0][0].downloadUrl).toBe(DOWNLOAD);
		// The stored identity is the one an automatic grab would use.
		expect(spy.mock.calls[0][0].release.guid).toBe(DOWNLOAD);
		// A redacted comments link is dropped, never filled in.
		expect(spy.mock.calls[0][0].release.commentsUrl).toBeUndefined();
		spy.mockRestore();
	});

	it.each([
		['by id', { indexerId: 'idx-1' }],
		['by name', { indexerId: undefined }]
	])('refuses a redacted link on a foreign host, indexer %s', async (_label, indexerRef) => {
		const [shown] = await searchFor(result());

		const { status } = await grab({
			...shown,
			...indexerRef,
			guid: undefined,
			downloadUrl: 'https://evil.example/collect?x=[REDACTED]'
		});

		expect(status).toBe(410);
		expect(sentOut()).not.toMatch(/KEY/);
		expect(addDownload).not.toHaveBeenCalled();
		expect(addToQueue).not.toHaveBeenCalled();
	});

	it('refuses an entry that has expired', async () => {
		const [shown] = await searchFor(result({ title: 'Some.Movie.2024.1080p.WEB-DL-OLD' }));
		const now = Date.now();
		const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 61 * 60 * 1000);

		const { status, data } = await grab(shown);
		clock.mockRestore();

		expect(status).toBe(410);
		expect((data as { error: string }).error).toContain('no longer known');
		expect(addDownload).not.toHaveBeenCalled();
	});

	it('does not guess between two indexers that share a name', async () => {
		const title = 'Some.Movie.2024.720p.WEB-DL-TWIN';
		const other = DOWNLOAD.replace('RSSKEY', 'OTHERKEY');
		// Both links look the same once redacted.
		const [, second] = await searchFor(
			result({ title }),
			result({ title, indexerId: 'idx-2', downloadUrl: other, guid: other })
		);

		expect((await grab({ ...second, indexerId: undefined })).status).toBe(410);
		expect(addDownload).not.toHaveBeenCalled();

		expect((await grab(second)).status).toBe(200);
		expect(addDownload.mock.calls[0][0].downloadUrl).toBe(other);
	});

	it.each(['usenet', 'streaming'])(
		'puts no key into the answer or the history of a failed %s grab',
		async (protocol) => {
			const title = `Some.Movie.2024.1080p.WEB-DL-FAIL${protocol}`;
			const [shown] = await searchFor(result({ title }));
			addDownload.mockImplementation(async ({ downloadUrl }) => {
				throw new Error(`cannot fetch ${downloadUrl}`);
			});
			const streamingKey = vi
				.spyOn(
					StreamingHandler.prototype as unknown as {
						isStreamingKeyAvailable: () => Promise<boolean>;
					},
					'isStreamingKeyAvailable'
				)
				.mockResolvedValue(true);

			const { status, data } = await grab({ ...shown, protocol });
			streamingKey.mockRestore();

			expect(status).toBe(500);
			expect(JSON.stringify(data)).not.toContain('RSSKEY');
			await vi.waitFor(() => {
				const rows = testDb.db
					.select()
					.from(downloadHistory)
					.where(eq(downloadHistory.title, title))
					.all();
				expect(rows).toHaveLength(1);
				expect(rows[0].statusReason).not.toContain('RSSKEY');
			});
		}
	);

	/** The compatible routes call the two internal routes through this. */
	const internalFetch = (async (path: string, init?: RequestInit) => {
		const url = `http://localhost${path}`;
		const { status, data } = init?.body
			? await api.post(POST, JSON.parse(init.body as string), { url, auth: 'admin' })
			: await api.get(searchRoute, { url, auth: 'admin' });
		return Response.json(data, { status });
	}) as typeof fetch;

	it.each(['release', 'release/push'])(
		'grabs what the compatible GET release showed through POST %s',
		async (route) => {
			const title = ' Some.Movie.2024.1080p.WEB-DL-ARR ';
			search.mockResolvedValue({
				releases: [result({ title })],
				totalResults: 1,
				indexerResults: []
			});
			const movieArrId = await getOrAssignArrId('movie', 'm1');
			const [shown] = await searchReleasesForMovie(internalFetch, movieArrId);
			expect(JSON.stringify(shown)).not.toContain('RSSKEY');

			const { status } =
				route === 'release'
					? await grabRelease(internalFetch, 'Radarr', shown)
					: await pushRelease('radarr', { ...shown, protocol: 'usenet' }, internalFetch);

			expect(status).toBe(200);
			expect(addDownload.mock.calls[0][0].downloadUrl).toBe(DOWNLOAD);
		}
	);

	it('grabs a streaming result from the compatible GET release as streaming', async () => {
		search.mockResolvedValue({
			releases: [
				result({
					protocol: 'streaming',
					downloadUrl: 'stream://movie/1',
					guid: 'stream-movie-1',
					commentsUrl: undefined
				})
			],
			totalResults: 1,
			indexerResults: []
		});
		const handle = vi.spyOn(StreamingHandler.prototype, 'handle').mockResolvedValue({
			success: true,
			queueId: 'queue-1',
			clientId: 'streaming',
			clientName: 'Streaming'
		});
		const [shown] = await searchReleasesForMovie(
			internalFetch,
			await getOrAssignArrId('movie', 'm1')
		);

		const { status } = await grabRelease(internalFetch, 'Radarr', shown);

		expect(status).toBe(200);
		expect(handle).toHaveBeenCalledOnce();
		expect(addDownload).not.toHaveBeenCalled();
		handle.mockRestore();
	});

	it('grabs a release under another name only once the user confirmed it', async () => {
		const [shown] = await searchFor(result({ title: 'Other.Name.German.DL.1080p.BluRay-GRP' }));

		const refused = await grab(shown);
		expect(refused.status).toBe(422);
		expect(refused.data).toMatchObject({ rejectionType: 'identity_mismatch' });
		expect(addDownload).not.toHaveBeenCalled();

		expect((await grab({ ...shown, identityConfirmed: true })).status).toBe(200);
		expect(addDownload).toHaveBeenCalledOnce();
	});

	it('leaves an automatic grab untouched', async () => {
		const literal = 'https://indexer.example/get?apikey=[REDACTED]';

		await grabService.grab({
			release: {
				title: 'Some.Movie.2024.2160p.WEB-DL-AUTO',
				downloadUrl: literal,
				protocol: 'usenet',
				indexerId: 'idx-1'
			},
			target: { type: 'movie', movieId: 'm1' },
			options: { force: true, isAutomatic: true, skipBlocklist: false, allowSidegrade: false }
		});

		expect(addDownload.mock.calls[0][0].downloadUrl).toBe(literal);
	});
});
