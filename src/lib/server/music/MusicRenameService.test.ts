import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync, existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as schema from '#lib/server/db/schema.js';
import {
	createTestDb,
	destroyTestDb,
	clearTestDb,
	type TestDatabase
} from '../../../test/db-helper.js';
import { musicRenameService } from './MusicRenameService.js';
import { musicAlbumFolder, musicTrackFileName } from './naming.js';
import { DEFAULT_NAMING_CONFIG } from '#lib/server/library/naming/NamingService.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	}
}));

let albumDir: string;
let albumId: string;

function seed(options: { path?: string | null; files: Array<{ path: string; trackId?: string }> }) {
	const mediaItemId = randomUUID();
	testDb.db
		.insert(schema.mediaItems)
		.values({ id: mediaItemId, kind: 'music', title: 'Discovery' })
		.run();
	const artistId = randomUUID();
	testDb.db.insert(schema.artists).values({ id: artistId, name: 'Daft Punk' }).run();
	albumId = randomUUID();
	testDb.db
		.insert(schema.albums)
		.values({
			id: albumId,
			mediaItemId,
			artistId,
			title: 'Discovery',
			year: 2001,
			path: options.path === undefined ? albumDir : options.path
		})
		.run();

	const trackId = randomUUID();
	testDb.db
		.insert(schema.tracks)
		.values({ id: trackId, albumId, title: 'Crescendolls', discNumber: 1, trackNumber: 5 })
		.run();

	for (const file of options.files) {
		testDb.db
			.insert(schema.trackFiles)
			.values({
				id: randomUUID(),
				albumId,
				trackId: file.trackId === 'none' ? null : (file.trackId ?? trackId),
				relativePath: file.path
			})
			.run();
	}

	return { trackId };
}

beforeEach(() => {
	clearTestDb(testDb);
	albumDir = mkdtempSync(join(tmpdir(), 'music-rename-'));
});

afterEach(async () => {
	await rm(albumDir, { recursive: true, force: true });
});

afterAll(() => {
	destroyTestDb(testDb);
});

describe('music naming', () => {
	const track = { trackNumber: 5, trackTitle: 'Crescendolls', discNumber: 1 };

	it('names a track by number and title, adding the disc only on multi-disc albums', () => {
		expect(musicTrackFileName(track, '.flac', DEFAULT_NAMING_CONFIG)).toBe(
			'05 - Crescendolls.flac'
		);
		expect(
			musicTrackFileName(
				{ ...track, discNumber: 2, multiDisc: true },
				'.MP3',
				DEFAULT_NAMING_CONFIG
			)
		).toBe('2-05 - Crescendolls.mp3');
	});

	it('returns null without a track number or title', () => {
		expect(musicTrackFileName({ trackTitle: 'x' }, '.flac', DEFAULT_NAMING_CONFIG)).toBeNull();
	});

	it('builds Artist/Album (Year), keeping slashes in names from adding folders', () => {
		const info = { albumArtist: 'AC/DC', album: 'Back in Black', year: 1980 };
		expect(musicAlbumFolder(info, DEFAULT_NAMING_CONFIG)).toBe(
			join('AC-DC', 'Back in Black (1980)')
		);
		expect(musicAlbumFolder({ ...info, year: null }, DEFAULT_NAMING_CONFIG)).toBe(
			join('AC-DC', 'Back in Black')
		);
	});

	it('renders quality and id tokens, dropping empty brackets', () => {
		const config = {
			...DEFAULT_NAMING_CONFIG,
			musicTrackFileFormat: '{Track:00} {TrackTitle} [{AudioCodec} {SampleRate}] ({AlbumMbId})'
		};
		expect(
			musicTrackFileName({ ...track, audioCodec: 'FLAC', sampleRateHz: 44100 }, '.flac', config)
		).toBe('05 Crescendolls [FLAC 44.1kHz].flac');
	});
});

describe('MusicRenameService.previewAlbum', () => {
	it('targets the canonical name without moving the file', () => {
		writeFileSync(join(albumDir, '05 Crescendolls.flac'), 'audio');
		seed({ files: [{ path: '05 Crescendolls.flac' }] });

		const preview = musicRenameService.previewAlbum(albumId);

		expect(preview.totalFiles).toBe(1);
		expect(preview.totalWillChange).toBe(1);
		expect(preview.willChange[0].newRelativePath).toBe('05 - Crescendolls.flac');
		expect(existsSync(join(albumDir, '05 - Crescendolls.flac'))).toBe(false);
	});

	it('reports an already-correct name as correct', () => {
		writeFileSync(join(albumDir, '05 - Crescendolls.flac'), 'audio');
		seed({ files: [{ path: '05 - Crescendolls.flac' }] });

		const preview = musicRenameService.previewAlbum(albumId);

		expect(preview.totalAlreadyCorrect).toBe(1);
		expect(preview.totalWillChange).toBe(0);
	});

	it('marks two files that resolve to one name as a collision', () => {
		writeFileSync(join(albumDir, '05 Crescendolls.flac'), 'audio');
		writeFileSync(join(albumDir, '05-Crescendolls.flac'), 'audio');
		const { trackId } = seed({ files: [] });
		for (const path of ['05 Crescendolls.flac', '05-Crescendolls.flac']) {
			testDb.db
				.insert(schema.trackFiles)
				.values({ id: randomUUID(), albumId, trackId, relativePath: path })
				.run();
		}

		const preview = musicRenameService.previewAlbum(albumId);

		expect(preview.totalCollisions).toBe(2);
		expect(preview.totalWillChange).toBe(0);
		expect(preview.collisions[0].collisionsWith).toHaveLength(1);
	});

	it('errors instead of guessing when the file has no track', () => {
		writeFileSync(join(albumDir, 'unknown.flac'), 'audio');
		seed({ files: [{ path: 'unknown.flac', trackId: 'none' }] });

		const preview = musicRenameService.previewAlbum(albumId);

		expect(preview.totalErrors).toBe(1);
		expect(preview.errors[0].error).toMatch(/not linked/);
	});
});

describe('MusicRenameService.executeRenames', () => {
	it('moves the file and rewrites the stored relative path', async () => {
		writeFileSync(join(albumDir, '05 Crescendolls.flac'), 'audio');
		seed({ files: [{ path: '05 Crescendolls.flac' }] });
		const file = testDb.db.select().from(schema.trackFiles).all()[0];

		const result = await musicRenameService.executeRenames([file.id]);

		expect(result.succeeded).toBe(1);
		expect(result.failed).toBe(0);
		expect(existsSync(join(albumDir, '05 - Crescendolls.flac'))).toBe(true);
		expect(existsSync(join(albumDir, '05 Crescendolls.flac'))).toBe(false);
		expect(testDb.db.select().from(schema.trackFiles).all()[0].relativePath).toBe(
			'05 - Crescendolls.flac'
		);
		expect(musicRenameService.previewAlbum(albumId).totalAlreadyCorrect).toBe(1);
	});

	it('refuses a missing source instead of creating a row that points nowhere', async () => {
		seed({ files: [{ path: 'gone.flac' }] });
		const file = testDb.db.select().from(schema.trackFiles).all()[0];

		const result = await musicRenameService.executeRenames([file.id]);

		expect(result.failed).toBe(1);
		expect(result.results[0].error).toMatch(/missing/);
		expect(testDb.db.select().from(schema.trackFiles).all()[0].relativePath).toBe('gone.flac');
	});
});
