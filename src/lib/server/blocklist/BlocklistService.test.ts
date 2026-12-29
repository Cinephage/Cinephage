import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createTestDb, destroyTestDb, type TestDatabase } from '../../../test/db-helper.js';
import {
	albums,
	artists,
	blocklist,
	indexers,
	mediaItems,
	movies,
	series
} from '#lib/server/db/schema.js';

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

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	},
	initializeDatabase: vi.fn().mockResolvedValue(undefined)
}));

const { blocklistService } = await import('./BlocklistService.js');
type BlocklistReason = import('./BlocklistService.js').BlocklistReason;
type BlocklistAddRelease = import('./BlocklistService.js').BlocklistAddRelease;

const MOVIE_ID = 'movie-1';
const SERIES_ID = 'series-1';

function insertEntry(overrides: Partial<typeof blocklist.$inferInsert> = {}) {
	testDb.db
		.insert(blocklist)
		.values({
			title: 'Some.Release.1080p',
			reason: 'download_failed',
			sourceTitle: 'Some.Release.1080p',
			...overrides
		})
		.run();
}

describe('BlocklistService.getBlockedIdentifiers', () => {
	beforeEach(() => {
		testDb.db.delete(blocklist).run();
		testDb.db.delete(movies).run();
		testDb.db.delete(series).run();
		testDb.db
			.insert(movies)
			.values([
				{ id: MOVIE_ID, tmdbId: 101, title: 'Movie One', path: '/media/movie-one' },
				{ id: 'other-movie', tmdbId: 102, title: 'Movie Two', path: '/media/movie-two' }
			])
			.run();
		testDb.db
			.insert(series)
			.values({ id: SERIES_ID, tmdbId: 201, title: 'Series One', path: '/media/series-one' })
			.run();
	});

	it('returns hashes and titles scoped to the given movie', async () => {
		insertEntry({
			movieId: MOVIE_ID,
			infoHash: 'HASH_A',
			sourceTitle: 'Movie.Release.A'
		});
		insertEntry({
			movieId: 'other-movie',
			infoHash: 'HASH_OTHER',
			sourceTitle: 'Other.Release'
		});

		const { blockedHashes, blockedTitles } = await blocklistService.getBlockedIdentifiers(MOVIE_ID);

		expect(blockedHashes.has('HASH_A')).toBe(true);
		expect(blockedTitles.has('Movie.Release.A')).toBe(true);
		expect(blockedHashes.has('HASH_OTHER')).toBe(false);
		expect(blockedTitles.has('Other.Release')).toBe(false);
	});

	it('scopes to the given series when seriesId is provided', async () => {
		insertEntry({
			seriesId: SERIES_ID,
			infoHash: 'SERIES_HASH',
			sourceTitle: 'Series.Release'
		});

		const { blockedHashes, blockedTitles } = await blocklistService.getBlockedIdentifiers(
			undefined,
			SERIES_ID
		);

		expect(blockedHashes.has('SERIES_HASH')).toBe(true);
		expect(blockedTitles.has('Series.Release')).toBe(true);
	});

	it('excludes expired entries but keeps never-expiring ones', async () => {
		const past = new Date(Date.now() - 60_000).toISOString();
		insertEntry({
			movieId: MOVIE_ID,
			infoHash: 'EXPIRED_HASH',
			sourceTitle: 'Expired.Release',
			expiresAt: past
		});
		insertEntry({
			movieId: MOVIE_ID,
			infoHash: 'PERMANENT_HASH',
			sourceTitle: 'Permanent.Release',
			expiresAt: null
		});

		const { blockedHashes, blockedTitles } = await blocklistService.getBlockedIdentifiers(MOVIE_ID);

		expect(blockedHashes.has('PERMANENT_HASH')).toBe(true);
		expect(blockedTitles.has('Permanent.Release')).toBe(true);
		expect(blockedHashes.has('EXPIRED_HASH')).toBe(false);
		expect(blockedTitles.has('Expired.Release')).toBe(false);
	});

	it('includes entries whose expiry is still in the future', async () => {
		const future = new Date(Date.now() + 60 * 60_000).toISOString();
		insertEntry({
			movieId: MOVIE_ID,
			infoHash: 'FUTURE_HASH',
			sourceTitle: 'Future.Release',
			expiresAt: future
		});

		const { blockedHashes } = await blocklistService.getBlockedIdentifiers(MOVIE_ID);

		expect(blockedHashes.has('FUTURE_HASH')).toBe(true);
	});

	it('omits null infoHash and sourceTitle values from the sets', async () => {
		insertEntry({
			movieId: MOVIE_ID,
			infoHash: null,
			sourceTitle: null,
			title: 'No.Identifiers'
		});

		const { blockedHashes, blockedTitles } = await blocklistService.getBlockedIdentifiers(MOVIE_ID);

		expect(blockedHashes.size).toBe(0);
		expect(blockedTitles.size).toBe(0);
	});

	it('returns empty sets when nothing is blocked for the target', async () => {
		const { blockedHashes, blockedTitles } =
			await blocklistService.getBlockedIdentifiers('unknown-movie');

		expect(blockedHashes.size).toBe(0);
		expect(blockedTitles.size).toBe(0);
	});
});

describe('BlocklistService album scope', () => {
	beforeEach(() => {
		testDb.db.delete(blocklist).run();
		testDb.db.delete(albums).run();
		testDb.db.delete(mediaItems).run();
		testDb.db.delete(artists).run();
		testDb.db
			.insert(mediaItems)
			.values([
				{ id: 'mi-album-1', kind: 'album', title: 'Album One' },
				{ id: 'mi-album-2', kind: 'album', title: 'Album Two' }
			])
			.run();
		testDb.db.insert(artists).values({ id: 'ar-1', name: 'Artist One' }).run();
		testDb.db
			.insert(albums)
			.values([
				{ id: 'album-1', mediaItemId: 'mi-album-1', artistId: 'ar-1', title: 'Album One' },
				{ id: 'album-2', mediaItemId: 'mi-album-2', artistId: 'ar-1', title: 'Album Two' }
			])
			.run();
	});

	it('records and scopes an album rejection by album id', async () => {
		blocklistService.addToBlocklist(
			{ title: 'Album.One.FLAC', infoHash: 'HASH_ALBUM' },
			{ albumId: 'album-1', reason: 'import_failed', message: 'bad tags' }
		);

		const sameAlbum = await blocklistService.isBlocklisted(
			{ title: 'Album.One.FLAC', infoHash: 'HASH_ALBUM' },
			{ albumId: 'album-1' }
		);
		expect(sameAlbum.blocked).toBe(true);

		const otherAlbum = await blocklistService.isBlocklisted(
			{ title: 'Album.One.FLAC', infoHash: 'HASH_ALBUM' },
			{ albumId: 'album-2' }
		);
		expect(otherAlbum.blocked).toBe(false);

		const identifiers = await blocklistService.getBlockedIdentifiers(
			undefined,
			undefined,
			'album-1'
		);
		expect(identifiers.blockedHashes.has('HASH_ALBUM')).toBe(true);

		await blocklistService.clearAlbumBlocklist('album-1');
		expect(
			(await blocklistService.getBlockedIdentifiers(undefined, undefined, 'album-1')).blockedHashes
				.size
		).toBe(0);
	});
});

describe('BlocklistService.addToBlocklist', () => {
	const RELEASE = { title: 'Some.Release.1080p', indexerId: 'deleted-indexer' };
	const OPTIONS = { movieId: MOVIE_ID, reason: 'download_failed' as const };

	beforeEach(() => {
		testDb.db.delete(blocklist).run();
		testDb.db.delete(indexers).run();
		testDb.db.delete(movies).run();
		testDb.db
			.insert(movies)
			.values({ id: MOVIE_ID, tmdbId: 101, title: 'Movie One', path: '/media/movie-one' })
			.run();
	});

	function insertIndexer(id: string) {
		testDb.db
			.insert(indexers)
			.values({ id, name: id, definitionId: 'example', baseUrl: 'http://indexer.invalid' })
			.run();
	}

	function entries() {
		return testDb.db.select().from(blocklist).all();
	}

	it('writes the entry without the indexer when the indexer no longer exists', () => {
		const id = blocklistService.addToBlocklist(RELEASE, OPTIONS);

		expect(entries()).toEqual([expect.objectContaining({ id, indexerId: null })]);
	});

	it('blocks the release from any indexer after its own indexer was deleted', async () => {
		blocklistService.addToBlocklist(RELEASE, OPTIONS);

		for (const indexerId of ['deleted-indexer', 'other-indexer', undefined]) {
			const result = await blocklistService.isBlocklisted(
				{ title: RELEASE.title, indexerId },
				{ movieId: MOVIE_ID }
			);
			expect(result.blocked).toBe(true);
		}
	});

	it('control: stores an existing indexer with the entry', () => {
		insertIndexer('indexer-1');

		blocklistService.addToBlocklist({ ...RELEASE, indexerId: 'indexer-1' }, OPTIONS);

		expect(entries()).toEqual([expect.objectContaining({ indexerId: 'indexer-1' })]);
	});

	it('replaces the earlier entry of a release whose indexer was deleted since', () => {
		insertIndexer(RELEASE.indexerId);
		blocklistService.addToBlocklist(RELEASE, OPTIONS);
		testDb.db.delete(indexers).run();

		const id = blocklistService.addToBlocklist(RELEASE, OPTIONS);

		expect(entries()).toEqual([expect.objectContaining({ id, indexerId: null })]);
	});

	it('keeps the entry of another indexer when the named indexer is gone', () => {
		insertIndexer('indexer-1');
		insertEntry({ movieId: MOVIE_ID, indexerId: 'indexer-1', reason: 'manual' });

		const id = blocklistService.addToBlocklist(RELEASE, OPTIONS);

		expect(entries()).toHaveLength(2);
		expect(entries()).toContainEqual(
			expect.objectContaining({ indexerId: 'indexer-1', reason: 'manual' })
		);
		expect(entries()).toContainEqual(expect.objectContaining({ id, indexerId: null }));
	});

	it('keeps the earlier entry when the new one cannot be written', () => {
		insertEntry({ movieId: MOVIE_ID, reason: 'manual' });
		testDb.sqlite.exec(
			`CREATE TRIGGER refuse_blocklist BEFORE INSERT ON blocklist
			BEGIN SELECT RAISE(ABORT, 'write refused'); END`
		);

		try {
			expect(() => blocklistService.addToBlocklist({ title: RELEASE.title }, OPTIONS)).toThrow(
				'write refused'
			);
		} finally {
			testDb.sqlite.exec('DROP TRIGGER refuse_blocklist');
		}

		expect(entries()).toEqual([expect.objectContaining({ reason: 'manual' })]);
	});

	it('writes nothing when the earlier entry cannot be removed', () => {
		insertEntry({ movieId: MOVIE_ID });
		const before = entries();
		testDb.sqlite.exec(
			`CREATE TRIGGER refuse_removal BEFORE DELETE ON blocklist
			BEGIN SELECT RAISE(ABORT, 'removal refused'); END`
		);

		try {
			expect(() => blocklistService.addToBlocklist({ title: RELEASE.title }, OPTIONS)).toThrow(
				'removal refused'
			);
		} finally {
			testDb.sqlite.exec('DROP TRIGGER refuse_removal');
		}

		expect(entries()).toEqual(before);
	});
});

describe("BlocklistService.addToBlocklist and a person's entry", () => {
	const HOUR = 60 * 60 * 1000;
	const TITLE = 'Some.Release.1080p';
	const HASH = '0123456789abcdef0123456789abcdef01234567';

	beforeEach(() => {
		vi.useFakeTimers({ toFake: ['Date'] });
		testDb.db.delete(blocklist).run();
		testDb.db.delete(indexers).run();
		testDb.db.delete(movies).run();
		testDb.db
			.insert(movies)
			.values([
				{ id: MOVIE_ID, tmdbId: 101, title: 'Movie One', path: '/media/movie-one' },
				{ id: 'other-movie', tmdbId: 102, title: 'Movie Two', path: '/media/movie-two' }
			])
			.run();
		testDb.db
			.insert(indexers)
			.values(
				['ix-a', 'ix-b'].map((id) => ({
					id,
					name: id,
					definitionId: id,
					baseUrl: 'http://indexer.invalid'
				}))
			)
			.run();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	function add(
		reason: BlocklistReason,
		expiresInHours?: number,
		release: Partial<BlocklistAddRelease> = {},
		movieId: string | undefined = MOVIE_ID
	) {
		return blocklistService.addToBlocklist(
			{ title: TITLE, indexerId: 'ix-a', ...release },
			{ movieId, reason, expiresInHours }
		);
	}

	const later = (hours: number) => vi.setSystemTime(new Date(Date.now() + hours * HOUR));

	const entries = () => testDb.db.select().from(blocklist).all();
	const reasons = () =>
		entries()
			.map((e) => e.reason)
			.sort();

	async function isBlocked(
		release: { indexerId?: string; infoHash?: string } = {},
		ignoreReasons?: BlocklistReason[]
	) {
		const result = await blocklistService.isBlocklisted(
			{ title: TITLE, indexerId: 'ix-a', ...release },
			{ movieId: MOVIE_ID, ignoreReasons }
		);
		return result.blocked;
	}

	it.each<[string, number | undefined, BlocklistReason, number | undefined]>([
		['a permanent block when a download fails', undefined, 'download_failed', 72],
		['a block for a week when a download fails', 168, 'download_failed', 72],
		['a block shorter than the automatic one', 24, 'download_failed', 72],
		['a permanent block when a failure is permanent too', undefined, 'download_failed', undefined],
		['a permanent block when an import fails', undefined, 'import_failed', 72],
		['a permanent block when a file type is blocked', undefined, 'blocked_extension', undefined],
		['a permanent block when a release proves bad', undefined, 'bad_release', 720],
		['a permanent block against a duplicate', undefined, 'duplicate', 72],
		['a permanent block against a quality mismatch', undefined, 'quality_mismatch', 72]
	])('keeps %s, beside the automatic entry', (_, hours, reason, automaticHours) => {
		add('manual', hours);
		const [persons] = entries();
		later(1);

		const id = add(reason, automaticHours);

		expect(entries()).toHaveLength(2);
		expect(entries()).toContainEqual(persons);
		expect(entries()).toContainEqual(expect.objectContaining({ id, reason }));
	});

	it('still blocks the release when the automatic entry has run out', async () => {
		add('manual');
		add('download_failed', 72);

		later(73);

		expect(await isBlocked()).toBe(true);
		// What the retry of a queue item asks
		expect(await isBlocked({}, ['download_failed'])).toBe(true);
	});

	it('keeps a block of every indexer when the download came from one', async () => {
		add('manual', undefined, { indexerId: undefined });

		add('download_failed', 72);

		later(73);
		expect(await isBlocked({ indexerId: 'ix-b' })).toBe(true);
	});

	it('keeps the block of one indexer when the failed download names none', async () => {
		add('manual');

		add('download_failed', 72, { indexerId: undefined });

		later(73);
		expect(await isBlocked()).toBe(true);
	});

	it('keeps the block of a torrent that then fails from another indexer', async () => {
		add('manual', undefined, { infoHash: HASH });

		add('download_failed', 72, { indexerId: 'ix-b', infoHash: HASH });

		later(73);
		expect(await isBlocked({ infoHash: HASH })).toBe(true);
	});

	it('keeps it when the automatic entry names no film', () => {
		add('manual', undefined, { infoHash: HASH });

		add('download_failed', 72, { indexerId: undefined, infoHash: HASH }, undefined);

		expect(entries()).toContainEqual(
			expect.objectContaining({ reason: 'manual', movieId: MOVIE_ID, expiresAt: null })
		);
	});

	it('keeps one automatic entry, started again, when the download fails repeatedly', async () => {
		add('manual', 24);
		add('download_failed', 72);
		later(48);

		const id = add('download_failed', 72);

		// The block of 24 hours has run out by now
		expect(entries()).toEqual([expect.objectContaining({ id })]);
		later(71);
		expect(await isBlocked()).toBe(true);
		later(2);
		expect(await isBlocked()).toBe(false);
	});

	it.each([
		['has run out', 2],
		['runs out this very moment', 1]
	])('control: replaces the entry of a person that %s', (_, hours) => {
		add('manual', 1);
		later(hours);

		const id = add('download_failed', 72);

		expect(entries()).toEqual([expect.objectContaining({ id, reason: 'download_failed' })]);
	});

	it.each<[string, BlocklistReason, number | undefined, BlocklistReason, number | undefined]>([
		['a permanent import failure', 'import_failed', undefined, 'download_failed', 72],
		['a longer block of the same kind', 'download_failed', 168, 'download_failed', 72],
		['a permanent failed download', 'download_failed', undefined, 'bad_release', 24]
	])('control: an automatic entry replaces %s', (_, first, firstHours, second, secondHours) => {
		add(first, firstHours);

		const id = add(second, secondHours);

		expect(entries()).toEqual([expect.objectContaining({ id, reason: second })]);
	});

	it.each<[string, BlocklistReason, number | undefined]>([
		['their permanent block', 'manual', undefined],
		['a permanent automatic block', 'import_failed', undefined],
		['a failed download', 'download_failed', 72]
	])('control: a new decision of a person replaces %s', (_, reason, hours) => {
		add(reason, hours);

		const id = add('manual', 1);

		expect(entries()).toEqual([expect.objectContaining({ id, reason: 'manual' })]);
	});

	it.each<[string, Partial<BlocklistAddRelease>, Partial<BlocklistAddRelease>, string]>([
		['another usenet indexer', {}, { indexerId: 'ix-b' }, MOVIE_ID],
		['a torrent block without a hash', {}, { infoHash: HASH }, MOVIE_ID],
		['a hash in upper case', { infoHash: HASH.toUpperCase() }, { infoHash: HASH }, MOVIE_ID],
		['another title', { infoHash: HASH, title: 'Other.Name' }, { infoHash: HASH }, MOVIE_ID],
		['another film', {}, {}, 'other-movie']
	])('control: has two entries for %s', (_, persons, failed, failedMovieId) => {
		add('manual', undefined, persons);

		add('download_failed', 72, failed, failedMovieId);

		expect(reasons()).toEqual(['download_failed', 'manual']);
	});
});

afterAll(() => {
	destroyTestDb(testDb);
});
