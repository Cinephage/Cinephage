import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import {
	createTestDb,
	destroyTestDb,
	clearTestDb,
	type TestDatabase
} from '../../../test/db-helper.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	}
}));

const { autoLinkArtist, linkArtist, unlinkArtist } = await import('./artist-link.js');
const { musicAlbumService } = await import('./MusicAlbumService.js');
const { musicBrainz } = await import('./musicbrainz.js');
const { invalidatePageCache } = await import('./pageCache.js');
const { artists } = await import('#lib/server/db/schema.js');

let artistId: string;
const stored = () => testDb.db.select().from(artists).where(eq(artists.id, artistId)).get()!;

/** MusicBrainz knows two artists of one name; `titles` is what each released. */
function namesakes(titles: Record<string, string[]>) {
	vi.spyOn(musicBrainz, 'searchArtists').mockResolvedValue(
		Object.keys(titles).map((mbid) => ({ mbid, name: 'Nirvana' }))
	);
	vi.spyOn(musicBrainz, 'getArtist').mockImplementation(
		async (mbid) =>
			({ mbid, name: 'Nirvana', genres: [] }) as unknown as Awaited<
				ReturnType<typeof musicBrainz.getArtist>
			>
	);
	vi.spyOn(musicBrainz, 'getArtistReleaseGroups').mockImplementation(async (mbid) => ({
		releaseGroups: titles[mbid].map((title) => ({ mbid: `${mbid}-${title}`, title })) as never,
		total: titles[mbid].length
	}));
}

beforeEach(() => {
	clearTestDb(testDb);
	vi.restoreAllMocks();
	invalidatePageCache();
	const { albumId } = musicAlbumService.addCatalogAlbum({
		album: { sourceId: '1', title: 'Nevermind' },
		artist: { name: 'Nirvana' },
		tracks: [],
		libraryId: null,
		rootFolderId: null
	} as unknown as Parameters<typeof musicAlbumService.addCatalogAlbum>[0]);
	artistId = musicAlbumService.getAlbum(albumId)!.artistId;
});

afterAll(() => destroyTestDb(testDb));

describe('artist linking', () => {
	it('links the one namesake that released an owned album', async () => {
		namesakes({ grunge: ['Nevermind'], psych: ['All of Us'] });

		await expect(autoLinkArtist(artistId)).resolves.toBe(true);
		expect(stored().mbid).toBe('grunge');
	});

	it('links nobody when the albums fit two artists or none', async () => {
		namesakes({ grunge: ['Nevermind'], tribute: ['Nevermind'] });

		await expect(autoLinkArtist(artistId)).resolves.toBe(false);
		expect(stored()).toMatchObject({ mbid: null, linkState: 'unmatched' });
	});

	it('refuses a hand-picked artist with none of the albums, and remembers an unlink', async () => {
		namesakes({ grunge: ['Nevermind'], psych: ['All of Us'] });

		await expect(linkArtist(artistId, 'psych')).rejects.toThrow('None of your albums');
		await linkArtist(artistId, 'grunge');
		unlinkArtist(artistId);

		await expect(autoLinkArtist(artistId)).resolves.toBe(false);
		expect(stored()).toMatchObject({ mbid: null, linkState: 'declined' });
	});
});
