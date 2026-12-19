import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
	createTestDb,
	destroyTestDb,
	clearTestDb,
	type TestDatabase
} from '../../../../../test/db-helper';
import { createRequestEvent } from '../../../../../test/api-helper';
import { rootFolders, movies, subtitles } from '#lib/server/db/schema.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	}
}));

const { GET } = await import('./+server');

const TEST_DIR = join(tmpdir(), `cinephage-playback-subtitle-test-${process.pid}`);
const ROOT_FOLDER_ID = 'rf-sub-1';
const MOVIE_ID = 'movie-sub-1';

async function callGet(subtitleId: string, auth: 'admin' | 'user' = 'user'): Promise<Response> {
	const request = new Request(`http://localhost/api/playback/subtitles/${subtitleId}`, {
		method: 'GET'
	});
	return GET(createRequestEvent(request, { subtitleId }, { auth }) as any);
}

beforeAll(() => {
	mkdirSync(TEST_DIR, { recursive: true });
	writeFileSync(join(TEST_DIR, 'movie.en.srt'), '1\n00:00:01,000 --> 00:00:02,000\nHello there\n');
	writeFileSync(join(TEST_DIR, 'movie.fr.ass'), '[Script Info]\nTitle: test\n');
});

afterAll(() => {
	rmSync(TEST_DIR, { recursive: true, force: true });
	destroyTestDb(testDb);
});

beforeEach(async () => {
	clearTestDb(testDb);
	await testDb.db.insert(rootFolders).values({
		id: ROOT_FOLDER_ID,
		name: 'Movies',
		path: TEST_DIR,
		mediaType: 'movie'
	});
	await testDb.db.insert(movies).values({
		id: MOVIE_ID,
		tmdbId: 777,
		title: 'Subtitle Movie',
		path: '',
		rootFolderId: ROOT_FOLDER_ID
	});
	await testDb.db.insert(subtitles).values([
		{
			id: 'sub-srt',
			movieId: MOVIE_ID,
			relativePath: 'movie.en.srt',
			language: 'en',
			format: 'srt'
		},
		{
			id: 'sub-ass',
			movieId: MOVIE_ID,
			relativePath: 'movie.fr.ass',
			language: 'fr',
			format: 'ass'
		}
	]);
});

describe('GET /api/playback/subtitles/[subtitleId]', () => {
	it('serves a stored SRT as WebVTT for a signed-in viewer', async () => {
		const res = await callGet('sub-srt', 'user');
		expect(res.status).toBe(200);
		expect(res.headers.get('content-type')).toContain('text/vtt');
		const body = await res.text();
		expect(body).toContain('WEBVTT');
		expect(body).toContain('Hello there');
	});

	it('refuses formats that cannot be served as WebVTT', async () => {
		const res = await callGet('sub-ass');
		expect(res.status).toBe(415);
	});

	it('returns 404 for unknown subtitle ids', async () => {
		const res = await callGet('does-not-exist');
		expect(res.status).toBe(404);
	});

	it('rejects a subtitle over the 4 MB cap', async () => {
		const bigPath = join(TEST_DIR, 'movie.big.en.srt');
		writeFileSync(bigPath, '1\n00:00:01,000 --> 00:00:02,000\n' + 'a'.repeat(4 * 1024 * 1024));
		await testDb.db.insert(subtitles).values({
			id: 'sub-big',
			movieId: MOVIE_ID,
			relativePath: 'movie.big.en.srt',
			language: 'en',
			format: 'srt'
		});
		const res = await callGet('sub-big');
		expect(res.status).toBe(413);
	});
});
