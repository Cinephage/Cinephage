import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	clearTestDb,
	createTestDb,
	destroyTestDb,
	type TestDatabase
} from '../../../test/db-helper.js';
import { createTestUser } from '../../../test/fixtures/auth.js';
import {
	albums,
	artists,
	episodeFiles,
	episodes,
	libraries,
	libraryRootFolders,
	mediaItems,
	movieFiles,
	movies,
	requests,
	rootFolders,
	series,
	tracks,
	user,
	userHiddenLibraries
} from '#lib/server/db/schema.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	}
}));

const {
	asksForHiddenTitle,
	hiddenLibrariesFor,
	hiddenLibraryIds,
	isHidden,
	isTmdbTitleHidden,
	setHiddenLibraries,
	visibleArtist,
	visibleMovie,
	visibleRequest
} = await import('./visibility.js');
const { searchLibraryTitles } = await import('./quick-search.js');
const { getLibraryStatus, getRequestStateMap } = await import('./status.js');
const { musicAlbumService } = await import('#lib/server/music/MusicAlbumService.js');
const { musicArtistService } = await import('#lib/server/music/MusicArtistService.js');
const { musicTrackService } = await import('#lib/server/music/MusicTrackService.js');
const { storedAlbums } = await import('#lib/server/music/album-identity.js');
const { GET: listMovies } = await import('../../../routes/api/library/movies/+server.js');
const { GET: listSeries } = await import('../../../routes/api/library/series/+server.js');
const { PUT } =
	await import('../../../routes/api/settings/users/[userId]/hidden-libraries/+server.js');

const VIEWER = { id: 'viewer', role: 'user' };
const OTHER = { id: 'other', role: 'user' };
const ADMIN = { id: 'admin', role: 'admin' };

const { db } = testDb;

beforeEach(() => {
	db.delete(requests).run();
	clearTestDb(testDb);
	db.delete(userHiddenLibraries).run();
	db.delete(libraryRootFolders).run();
	db.delete(libraries).run();
	db.delete(user).run();
	for (const { id, role } of [VIEWER, OTHER, ADMIN]) {
		db.insert(user)
			.values(createTestUser({ id, role, email: `${id}@test.local`, username: id }))
			.run();
	}

	const library = (id: string, mediaType: string, isDefault: boolean) => ({
		id,
		name: id,
		slug: id,
		mediaType,
		isDefault
	});
	db.insert(libraries)
		.values([
			library('films', 'movie', true),
			library('kids', 'movie', false),
			library('shows', 'tv', true),
			library('music', 'music', true),
			library('vinyl', 'music', false)
		])
		.run();
	db.insert(rootFolders)
		.values([
			{ id: 'rf-kids', name: 'Kids', path: '/kids', mediaType: 'movie' },
			{ id: 'rf-tv', name: 'TV', path: '/tv', mediaType: 'tv' }
		])
		.run();
	db.insert(libraryRootFolders).values({ libraryId: 'kids', rootFolderId: 'rf-kids' }).run();

	db.insert(movies)
		.values([
			{ id: 'm-films', tmdbId: 1, title: 'Alpha one', path: 'a', libraryId: 'films' },
			{ id: 'm-kids', tmdbId: 2, title: 'Alpha two', path: 'b', libraryId: 'kids' },
			// Rows of before the libraries: by root folder, else the default one.
			{ id: 'm-folder', tmdbId: 3, title: 'Alpha three', path: 'c', rootFolderId: 'rf-kids' },
			{ id: 'm-none', tmdbId: 4, title: 'Alpha four', path: 'd' }
		])
		.run();
	db.insert(movieFiles)
		.values({ id: 'mf-kids', movieId: 'm-kids', relativePath: 'x.mkv', size: 1 })
		.run();
	db.insert(series)
		.values({ id: 's1', tmdbId: 2, title: 'Alpha show', path: 'e', libraryId: 'shows' })
		.run();
	db.insert(episodes).values({ id: 'e1', seriesId: 's1', seasonNumber: 1, episodeNumber: 1 }).run();
	db.insert(episodeFiles)
		.values({
			id: 'ef1',
			seriesId: 's1',
			seasonNumber: 1,
			episodeIds: ['e1'],
			relativePath: 'e.mkv',
			size: 1
		})
		.run();

	db.insert(artists)
		.values([
			{ id: 'both', name: 'Both', libraryId: 'music' },
			{ id: 'vinyl-only', name: 'Vinyl only', libraryId: 'music' },
			{ id: 'empty', name: 'Empty', libraryId: 'vinyl' }
		])
		.run();
	db.insert(mediaItems)
		.values(
			['al-music', 'al-vinyl', 'al-only'].map((id) => ({
				id: `mi-${id}`,
				kind: 'album',
				title: id
			}))
		)
		.run();
	db.insert(albums)
		.values([
			{
				id: 'al-music',
				mediaItemId: 'mi-al-music',
				title: 'One',
				artistId: 'both',
				libraryId: 'music'
			},
			{
				id: 'al-vinyl',
				mediaItemId: 'mi-al-vinyl',
				title: 'Two',
				artistId: 'both',
				libraryId: 'vinyl'
			},
			{
				id: 'al-only',
				mediaItemId: 'mi-al-only',
				title: 'Three',
				artistId: 'vinyl-only',
				libraryId: 'vinyl'
			}
		])
		.run();
	db.insert(tracks)
		.values([
			{ id: 't-music', albumId: 'al-music', title: 'Song one', trackNumber: 1 },
			{ id: 't-vinyl', albumId: 'al-vinyl', title: 'Song two', trackNumber: 1 }
		])
		.run();
});

afterAll(() => destroyTestDb(testDb));

const hide = (...ids: string[]) => {
	setHiddenLibraries(VIEWER.id, ids);
	return hiddenLibrariesFor(VIEWER);
};
const movieIds = (hidden: ReadonlySet<string>) =>
	db
		.select({ id: movies.id })
		.from(movies)
		.where(visibleMovie(hidden))
		.all()
		.map(({ id }) => id)
		.sort();

describe('what an account may see', () => {
	it('is everything until an admin hides a library, and only for that account', () => {
		expect(movieIds(hiddenLibrariesFor(VIEWER))).toHaveLength(4);
		expect(movieIds(hide('films'))).toEqual(['m-folder', 'm-kids']);
		expect(movieIds(hiddenLibrariesFor(OTHER))).toHaveLength(4);
	});

	it('is everything for an admin, whatever is stored', () => {
		setHiddenLibraries(ADMIN.id, ['films', 'kids']);
		expect(hiddenLibrariesFor(ADMIN).size).toBe(0);
		expect(hiddenLibrariesFor({ ...ADMIN, role: 'user' }).size).toBe(2);
	});

	it('places a movie without a library by its folder, else in the default library', () => {
		expect(movieIds(hide('kids'))).toEqual(['m-films', 'm-none']);
	});

	it('shows an artist through a visible album, or by the own library without any', () => {
		const names = (hidden: ReadonlySet<string>) =>
			db
				.select({ id: artists.id })
				.from(artists)
				.where(visibleArtist(hidden))
				.all()
				.map(({ id }) => id)
				.sort();
		expect(names(hide('vinyl'))).toEqual(['both']);
		expect(names(hide('music'))).toEqual(['both', 'empty', 'vinyl-only']);
	});
});

describe('a single title', () => {
	it('is hidden with its files, episodes and songs', () => {
		const hidden = hide('kids', 'shows', 'vinyl');
		expect(isHidden('movie', 'm-kids', hidden)).toBe(true);
		expect(isHidden('movie', 'm-films', hidden)).toBe(false);
		expect(isHidden('movie', 'unknown', hidden)).toBe(false);
		expect(isHidden('movieFile', 'mf-kids', hidden)).toBe(true);
		expect(isHidden('episode', 'e1', hidden)).toBe(true);
		expect(isHidden('episodeFile', 'ef1', hidden)).toBe(true);
		expect(isHidden('track', 't-vinyl', hidden)).toBe(true);
		expect(isHidden('track', 't-music', hidden)).toBe(false);
		expect(isHidden('artist', 'vinyl-only', hidden)).toBe(true);
		expect(isHidden('artist', 'both', hidden)).toBe(false);
	});

	it('is told apart by kind when a movie and a series share a TMDB id', () => {
		const hidden = hide('kids');
		expect(isTmdbTitleHidden('movie', 2, hidden)).toBe(true);
		expect(isTmdbTitleHidden('series', 2, hidden)).toBe(false);
	});

	it.each([
		['/library/movie/[id]', { id: 'm-kids' }],
		['/library/tv/[id]', { id: 's1' }],
		['/library/music/[id]', { id: 'al-vinyl' }],
		['/library/music/artist/[id]', { id: 'vinyl-only' }],
		['/api/library/movies/[id]', { id: 'm-kids' }],
		['/api/library/movies/[id]/anything/new', { id: 'm-kids' }],
		['/api/library/series/[id]', { id: 's1' }],
		['/api/music/albums/[id]', { id: 'al-vinyl' }],
		['/api/music/artists/[id]/image', { id: 'vinyl-only' }],
		['/api/streaming/library/movie/[fileId]', { fileId: 'mf-kids' }],
		['/api/streaming/library/episode/[fileId]', { fileId: 'ef1' }],
		['/api/streaming/music/track/[id]', { id: 't-vinyl' }],
		['/api/playback/trickplay/[kind]/[fileId]/[sheet]', { kind: 'movie', fileId: 'mf-kids' }],
		['/api/playback/trickplay/[kind]/[fileId]/[sheet]', { kind: 'episode', fileId: 'ef1' }]
	])('is refused at %s', (route, params) => {
		expect(asksForHiddenTitle(route, params, hide('kids', 'shows', 'vinyl'))).toBe(true);
		expect(asksForHiddenTitle(route, params, hide())).toBe(false);
	});

	it('leaves the lists and other pages alone', () => {
		const hidden = hide('kids');
		expect(asksForHiddenTitle('/api/library/movies', {}, hidden)).toBe(false);
		expect(asksForHiddenTitle('/discover/movie/[id]', { id: '2' }, hidden)).toBe(false);
		expect(asksForHiddenTitle(null, {}, hidden)).toBe(false);
	});
});

describe('lists', () => {
	it('leave a hidden title out of the quick search', async () => {
		const found = await searchLibraryTitles('alpha', 20, hide('kids', 'shows'));
		const text = JSON.stringify(found);
		expect(text).toContain('Alpha one');
		expect(text).not.toContain('Alpha two');
		expect(text).not.toContain('Alpha show');
	});

	it('leave a hidden title out of the library API', async () => {
		hide('kids', 'shows');
		const event = { locals: { user: VIEWER } } as never;
		const movieList = await (await listMovies(event)).json();
		expect(movieList.movies.map(({ id }: { id: string }) => id).sort()).toEqual([
			'm-films',
			'm-none'
		]);
		expect((await (await listSeries(event)).json()).series).toEqual([]);
		const all = await (await listMovies({ locals: { user: ADMIN } } as never)).json();
		expect(all.movies).toHaveLength(4);
	});

	it('mark a hidden title as not in the library', async () => {
		const hidden = hide('kids');
		expect((await getLibraryStatus([1], 'movie', hidden))[1].inLibrary).toBe(true);
		expect((await getLibraryStatus([2], 'movie', hidden))[2]?.inLibrary ?? false).toBe(false);
	});

	it('leave the albums, artists and songs of a hidden library out', () => {
		const hidden = hide('vinyl');
		const page = { offset: 0, limit: 50 };
		expect(musicAlbumService.listAlbums({ hidden }).map(({ id }) => id)).toEqual(['al-music']);
		expect(musicAlbumService.countLibrary(hidden).albums).toBe(1);
		const artistPage = musicArtistService.listArtistsPage({ ...page, hidden });
		expect(artistPage.rows.map(({ id }) => id)).toEqual(['both']);
		expect(artistPage.rows[0].albumCount).toBe(1);
		const trackPage = musicTrackService.listTracksPage({ ...page, hidden });
		expect(trackPage.rows.map(({ id }) => id)).toEqual(['t-music']);
		expect(storedAlbums(hidden).map(({ id }) => id)).toEqual(['al-music']);
	});
});

describe('requests of others', () => {
	it('do not give a hidden title away; the own ones stay', async () => {
		const request = (id: string, tmdbId: number, requestedBy: string) => ({
			id,
			mediaType: 'movie',
			tmdbId,
			title: id,
			status: 'approved',
			requestedBy
		});
		db.insert(requests)
			.values([
				request('other-hidden', 2, OTHER.id),
				request('other-visible', 1, OTHER.id),
				request('own-hidden', 3, VIEWER.id)
			])
			.run();
		hide('kids');

		const listed = db.select({ id: requests.id }).from(requests).where(visibleRequest(VIEWER));
		expect(
			listed
				.all()
				.map(({ id }) => id)
				.sort()
		).toEqual(['other-visible', 'own-hidden']);
		const states = await getRequestStateMap([1, 2, 3], 'movie', VIEWER);
		expect(states[1].requested).toBe('approved');
		expect(states[2].requested).toBe('none');
		expect(states[3].requested).toBe('approved');
	});
});

describe('PUT /api/settings/users/[userId]/hidden-libraries', () => {
	const put = (actor: typeof ADMIN, userId: string, libraryIds: unknown) =>
		PUT({
			locals: { user: actor },
			params: { userId },
			request: new Request('http://localhost/', {
				method: 'PUT',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ libraryIds })
			})
		} as never);

	it('replaces the list of an account', async () => {
		await put(ADMIN, VIEWER.id, ['films', 'kids']);
		const response = await put(ADMIN, VIEWER.id, ['kids', 'kids']);
		expect(await response.json()).toEqual({ success: true, hiddenLibraryIds: ['kids'] });
		expect(hiddenLibraryIds(VIEWER.id)).toEqual(['kids']);
	});

	it('refuses a viewer, an unknown account and an unknown library', async () => {
		expect((await put(VIEWER, VIEWER.id, [])).status).toBe(403);
		await expect(put(ADMIN, 'nobody', [])).rejects.toMatchObject({ statusCode: 404 });
		await expect(put(ADMIN, VIEWER.id, ['nope'])).rejects.toMatchObject({ statusCode: 400 });
		expect(hiddenLibraryIds(VIEWER.id)).toEqual([]);
	});
});
