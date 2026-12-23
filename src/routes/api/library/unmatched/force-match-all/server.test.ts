import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, destroyTestDb } from '../../../../../test/db-helper';

const testDb = createTestDb();
const { acceptMatch, matchFiles } = vi.hoisted(() => ({
	acceptMatch: vi.fn(),
	matchFiles: vi.fn(async () => ({ matched: 1, failed: 0 }))
}));

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	}
}));
vi.mock('#lib/server/library/media-matcher.js', () => ({ mediaMatcherService: { acceptMatch } }));
vi.mock('#lib/server/library/unmatched-file-service.js', () => ({
	unmatchedFileService: { matchFiles }
}));
vi.mock('#lib/server/auth/authorization.js', () => ({ requireAdmin: () => null }));

const { unmatchedFiles } = await import('#lib/server/db/schema.js');
const { POST } = await import('./+server.js');

const post = (body: unknown) =>
	POST({
		request: new Request('http://localhost', { method: 'POST', body: JSON.stringify(body) })
	} as Parameters<typeof POST>[0]);

describe('force-match-all type scope', () => {
	beforeEach(async () => {
		vi.clearAllMocks();
		await testDb.db.delete(unmatchedFiles);
		const video = { confidence: 1, tmdbId: 1 };
		const album = { confidence: 1, musicId: { kind: 'album', albumId: 'a' } };
		await testDb.db.insert(unmatchedFiles).values(
			(['movie', 'tv', 'music'] as const).map((mediaType) => ({
				path: `/media/${mediaType}`,
				mediaType,
				reason: 'released',
				suggestedMatches: [mediaType === 'music' ? album : video] as never
			}))
		);
	});

	it.each(['movie', 'tv'])('matches only %s files when scoped to it', async (mediaType) => {
		await post({ mediaType });
		expect(acceptMatch).toHaveBeenCalledTimes(1);
		expect(acceptMatch.mock.calls[0][2]).toBe(mediaType);
		expect(matchFiles).not.toHaveBeenCalled();
	});

	it('matches only music when scoped to it', async () => {
		await post({ mediaType: 'music' });
		expect(matchFiles).toHaveBeenCalledTimes(1);
		expect(acceptMatch).not.toHaveBeenCalled();
	});

	it('matches every type without a scope', async () => {
		await post({});
		expect(acceptMatch).toHaveBeenCalledTimes(2);
		expect(matchFiles).toHaveBeenCalledTimes(1);
	});

	it('rejects an unknown type', async () => {
		const res = await post({ mediaType: 'books' });
		expect(res.status).toBe(400);
		expect(acceptMatch).not.toHaveBeenCalled();
		expect(matchFiles).not.toHaveBeenCalled();
	});

	afterAll(() => destroyTestDb(testDb));
});
