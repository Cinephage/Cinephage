import { musicScopeFromParam, type ScopedLibrary } from '#lib/music/library-scope.js';
import type { PageServerLoad } from './$types.js';
import { getLibraryEntityService } from '#lib/server/library/LibraryEntityService.js';
import { musicAlbumService } from '#lib/server/music/MusicAlbumService.js';
import { musicArtistService } from '#lib/server/music/MusicArtistService.js';
import { musicTrackService } from '#lib/server/music/MusicTrackService.js';
import { musicProfileService } from '#lib/server/music/MusicProfileService.js';
import { musicScanIssueService } from '#lib/server/music/MusicScanIssueService.js';
import type { ArtistListSort, AlbumListSort } from '#lib/server/music/library-query.js';
import { hiddenLibrariesFor, type HiddenLibraries } from '#lib/server/library/visibility.js';

const PAGE_SIZE = 90;
const ARTIST_SORTS: ArtistListSort[] = ['name-asc', 'name-desc', 'albums-desc', 'missing-desc'];
const ALBUM_SORTS: AlbumListSort[] = [
	'artist-asc',
	'title-asc',
	'year-desc',
	'year-asc',
	'tracks-desc',
	'size-desc',
	'size-asc'
];
const SONG_SORTS = ['title-asc', 'artist-asc', 'album-asc', 'duration-desc'] as const;

/**
 * The first window of whichever tab the URL opens on, computed with the exact
 * same filters/sort/offset-0 the client's own first fetch would ask for - so
 * the initial fetch the page's effects would otherwise make on mount is
 * already answered by the time the page paints, the same way movies/TV avoid
 * a visible fetch-after-paint gap. Every further window (pagination, a filter
 * change) still goes through `/api/music/{artists,albums,songs}`, so the list
 * stays windowed rather than serving the whole library here.
 */
function loadInitialRows(url: URL, libraries: ScopedLibrary[], hidden: HiddenLibraries) {
	const browse = url.searchParams.get('type');
	const tab = browse === 'albums' || browse === 'songs' ? browse : 'artists';

	const q = url.searchParams.get('q')?.trim() || undefined;
	const file = url.searchParams.get('file') ?? 'all';
	const monitor = url.searchParams.get('monitor') ?? 'all';
	const scope = musicScopeFromParam(url.searchParams.get('library'), libraries);
	const libraryId = scope !== 'all' ? scope : undefined;
	const qualityParam = url.searchParams.get('quality') ?? 'all';
	const quality = qualityParam !== 'all' ? qualityParam : undefined;
	const rawSort = url.searchParams.get('sort');
	const releaseParam = url.searchParams.get('release');
	const release =
		releaseParam === 'Album' || releaseParam === 'EP' || releaseParam === 'Single'
			? releaseParam
			: undefined;

	if (tab === 'artists') {
		const sort = (
			rawSort && (ARTIST_SORTS as string[]).includes(rawSort) ? rawSort : 'name-asc'
		) as ArtistListSort;
		const { rows, total } = musicArtistService.listArtistsPage({
			q,
			file: file as 'all' | 'downloaded' | 'missing',
			monitor: monitor as 'all' | 'monitored' | 'unmonitored',
			libraryId,
			hidden,
			quality,
			sort,
			offset: 0,
			limit: PAGE_SIZE
		});
		return { tab, rows, total, hasMore: rows.length < total };
	}

	if (tab === 'albums') {
		const sort = (
			rawSort && (ALBUM_SORTS as string[]).includes(rawSort) ? rawSort : 'artist-asc'
		) as AlbumListSort;
		const { rows, total } = musicAlbumService.listAlbumsPage({
			q,
			file: file as 'all' | 'downloaded' | 'missing',
			monitor: monitor as 'all' | 'monitored' | 'unmonitored',
			libraryId,
			hidden,
			quality,
			release,
			sort,
			offset: 0,
			limit: PAGE_SIZE
		});
		return { tab, rows, total, hasMore: rows.length < total };
	}

	const sort = (
		rawSort && (SONG_SORTS as readonly string[]).includes(rawSort) ? rawSort : 'title-asc'
	) as (typeof SONG_SORTS)[number];
	const albumIds =
		quality && quality !== 'all'
			? musicAlbumService.albumIdsForEffectiveProfile(quality)
			: undefined;
	const { rows, total } = musicTrackService.listTracksPage({
		q,
		file: file as 'all' | 'downloaded' | 'missing',
		libraryId,
		hidden,
		albumIds,
		sort,
		offset: 0,
		limit: PAGE_SIZE
	});
	return { tab, rows, total, hasMore: rows.length < total };
}

/**
 * The music library list, artist-first.
 *
 * Beyond the first window below, rows are fetched a window at a time from
 * `/api/music/{artists,albums,songs}`; this load otherwise carries only what
 * the shell needs before that - the library, the profile vocabulary, and the
 * counts. Shipping the whole list here is what made the page grow with the
 * library. Nothing here touches the filesystem: `hasFile` is the cache the
 * importer maintains, exactly like `movies.has_file`.
 */
export const load: PageServerLoad = async ({ locals, url }) => {
	const hidden = hiddenLibrariesFor(locals.user);
	const libraries = (await getLibraryEntityService().listLibraries({ mediaType: 'music' })).filter(
		(entry) => !hidden.has(entry.id)
	);
	const library = libraries.find((entry) => entry.isDefault) ?? libraries[0] ?? null;
	const counts = musicAlbumService.countLibrary(hidden);
	const initialRows = loadInitialRows(url, libraries, hidden);

	return {
		initialRows,
		library: library
			? {
					id: library.id,
					name: library.name,
					slug: library.slug,
					rootFolderPath: library.defaultRootFolderPath,
					rootFolderCount: library.rootFolders.length,
					defaultSearchOnAdd: library.defaultSearchOnAdd
				}
			: null,
		libraries: libraries.map((entry) => ({
			id: entry.id,
			slug: entry.slug,
			name: entry.name,
			isDefault: entry.isDefault,
			defaultSearchOnAdd: entry.defaultSearchOnAdd
		})),
		qualityProfiles: musicProfileService.list().map((profile) => ({
			id: profile.id,
			name: profile.name,
			description: profile.description ?? '',
			isBuiltIn: profile.isBuiltIn,
			isDefault: profile.isDefault
		})),
		scanIssueCount: hidden.size > 0 ? 0 : musicScanIssueService.countPending(),
		counts: {
			albums: counts.albums
		}
	};
};
