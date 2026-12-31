<script lang="ts">
	import { withBase } from '#lib/paths.js';
	import { resolvePath } from '#lib/utils/routing.js';
	import { afterNavigate, invalidateAll, replaceState } from '$app/navigation';
	import {
		defaultMusicScope,
		musicScopeFromParam,
		musicScopeParam
	} from '#lib/music/library-scope.js';
	import type { PageData } from './$types.js';
	import {
		EighthNotes,
		Eye,
		EyeOff,
		Search,
		ChevronDown,
		Plus,
		Mic2,
		Disc3,
		Sparkles
	} from '@lucide/svelte';
	import * as m from '#lib/paraglide/messages.js';
	import { resolve } from '$app/paths';
	import LibraryMediaCard from '#lib/components/library/LibraryMediaCard.svelte';
	import LibraryMediaTable from '#lib/components/library/LibraryMediaTable.svelte';
	import LibraryListHeader from '#lib/components/library/list/LibraryListHeader.svelte';
	import LibraryDrawer from '#lib/components/library/LibraryDrawer.svelte';
	import {
		albumCardView,
		albumRowView,
		artistCardView,
		artistRowView
	} from '#lib/components/library/media-view.js';
	import TrackList from '#lib/components/music/TrackList.svelte';
	import MusicSearchModal from '#lib/components/music/MusicSearchModal.svelte';
	import MusicAddModal from '#lib/components/music/MusicAddModal.svelte';
	import { viewPreferences } from '#lib/stores/view-preferences.svelte.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import { SvelteSet, SvelteURLSearchParams } from 'svelte/reactivity';
	import LibraryBulkActionBar from '#lib/components/library/LibraryBulkActionBar.svelte';
	import { createListSelection } from '#lib/components/library/list/list-selection.svelte.js';
	import LibrarySelectControls from '#lib/components/library/list/LibrarySelectControls.svelte';
	import DeleteConfirmationModal from '#lib/components/ui/modal/DeleteConfirmationModal.svelte';
	import BulkDeleteModal from '#lib/components/library/BulkDeleteModal.svelte';
	import ArtistReleasesModal from '#lib/components/music/ArtistReleasesModal.svelte';
	import BulkQualityProfileModal from '#lib/components/library/BulkQualityProfileModal.svelte';
	import InfiniteSentinel from '#lib/components/ui/InfiniteSentinel.svelte';
	import type { ArtistCardData, TrackTableRow } from '#lib/components/music/music-card.js';

	let { data }: { data: PageData } = $props();

	type Browse = 'artists' | 'albums' | 'songs';
	type FileFilter = 'all' | 'downloaded' | 'missing';
	type MonitorFilter = 'all' | 'monitored' | 'unmonitored';
	/** One album row as the list endpoint returns it. */
	type AlbumRow = {
		id: string;
		title: string;
		artistId: string;
		artistName: string;
		artistMbid: string | null;
		year: number | null;
		trackCount: number | null;
		duration: number | null;
		hasFile: boolean | null;
		streamSource: string | null;
		monitored: boolean | null;
		coverPath: string | null;
		libraryId: string | null;
		qualityProfileId: string | null;
		sizeBytes: number;
		hasCover: boolean;
		effectiveProfileId: string;
		fileTrackCount: number;
	};

	const initial = new URLSearchParams(typeof window === 'undefined' ? '' : window.location.search);
	const initialBrowse = initial.get('type');
	let browse = $state<Browse>(
		initialBrowse === 'albums' || initialBrowse === 'songs' ? initialBrowse : 'artists'
	);
	let searchQuery = $state(initial.get('q') ?? '');
	let fileFilter = $state<FileFilter>((initial.get('file') as FileFilter) ?? 'all');
	let monitorFilter = $state<MonitorFilter>((initial.get('monitor') as MonitorFilter) ?? 'all');
	// svelte-ignore state_referenced_locally
	let libraryFilter = $state(musicScopeFromParam(initial.get('library'), data.libraries));
	const defaultScope = $derived(defaultMusicScope(data.libraries));
	const scopedLibrary = $derived(data.libraries.find((entry) => entry.id === libraryFilter));
	// The sidebar's library links land on this same page, so follow the URL.
	afterNavigate(({ to, type }) => {
		if (type === 'enter' || !to?.url.pathname.endsWith('/library/music')) return;
		libraryFilter = musicScopeFromParam(to.url.searchParams.get('library'), data.libraries);
		selection.clear();
	});
	let qualityFilter = $state(initial.get('quality') ?? 'all');
	/** Release type (album, EP, single); the albums view only. */
	let releaseFilter = $state(initial.get('release') ?? 'all');
	let sortField = $state(
		initial.get('sort') ??
			(initialBrowse === 'songs'
				? 'title-asc'
				: initialBrowse === 'albums'
					? 'artist-asc'
					: 'name-asc')
	);
	let drawerOpen = $state(false);
	let addOpen = $state(false);

	const isAdminUser = $derived(data.user?.role === 'admin');

	// Filtering is the server's job: every list request carries the same query,
	// file, monitoring, library and profile parameters, and the response is one
	// window plus the filtered total.

	// Rows arrive a window at a time; the server applies every filter, so the
	// browser only appends. `total` is the filtered count, not the loaded count.
	const PAGE_SIZE = 90;

	const ARTIST_SORTS = ['name-asc', 'name-desc', 'albums-desc', 'missing-desc'];
	const ALBUM_SORTS = [
		'artist-asc',
		'title-asc',
		'year-desc',
		'year-asc',
		'tracks-desc',
		'size-desc',
		'size-asc'
	];
	const SONG_SORTS = ['title-asc', 'artist-asc', 'album-asc', 'duration-desc'];

	// The initial window for whichever tab the URL opened on arrives with the
	// page itself - the same first fetch the effects below would otherwise
	// make on mount, paid for already. `skipFirst*Fetch` swallows just that one
	// redundant mount-time run; every later run (a real filter/search/sort
	// change) goes through the window fetch as usual.
	// svelte-ignore state_referenced_locally
	const initialRows = data.initialRows;
	let skipFirstArtistsFetch = initialRows?.tab === 'artists';
	let skipFirstAlbumsFetch = initialRows?.tab === 'albums';
	let skipFirstSongsFetch = initialRows?.tab === 'songs';

	let artists = $state<ArtistCardData[]>(
		initialRows?.tab === 'artists' ? (initialRows.rows as ArtistCardData[]) : []
	);
	let artistsTotal = $state(initialRows?.tab === 'artists' ? initialRows.total : 0);
	let artistsHasMore = $state(initialRows?.tab === 'artists' ? initialRows.hasMore : false);
	let artistsLoading = $state(false);
	let artistTimer: ReturnType<typeof setTimeout> | null = null;
	let artistRequest = 0;

	let albums = $state<AlbumRow[]>(
		initialRows?.tab === 'albums' ? (initialRows.rows as AlbumRow[]) : []
	);
	let albumsTotal = $state(initialRows?.tab === 'albums' ? initialRows.total : 0);
	let albumsHasMore = $state(initialRows?.tab === 'albums' ? initialRows.hasMore : false);
	let albumsLoading = $state(false);
	let albumTimer: ReturnType<typeof setTimeout> | null = null;
	let albumRequest = 0;

	function listParams(extra: Record<string, string> = {}, sort = 'name-asc'): URLSearchParams {
		const params = new SvelteURLSearchParams({
			file: fileFilter,
			monitor: monitorFilter,
			sort,
			...extra
		});
		if (searchQuery.trim()) params.set('q', searchQuery.trim());
		if (libraryFilter !== 'all') params.set('libraryId', libraryFilter);
		if (qualityFilter !== 'all') params.set('quality', qualityFilter);
		return params;
	}

	async function loadArtists(reset: boolean): Promise<void> {
		const request = ++artistRequest;
		const params = listParams(
			{
				offset: String(reset ? 0 : artists.length),
				limit: String(PAGE_SIZE)
			},
			ARTIST_SORTS.includes(sortField) ? sortField : 'name-asc'
		);
		artistsLoading = true;
		if (reset) artists = [];
		try {
			const response = await fetch(withBase(`/api/music/artists?${params}`));
			const body = await response.json().catch(() => ({}));
			if (request !== artistRequest) return;
			if (!response.ok) {
				toasts.error(body.error ?? m.music_searchFailed());
				return;
			}
			artists = reset ? (body.artists ?? []) : [...artists, ...(body.artists ?? [])];
			artistsTotal = body.total ?? artists.length;
			artistsHasMore = Boolean(body.hasMore);
		} catch (err) {
			if (request === artistRequest) {
				toasts.error(err instanceof Error ? err.message : m.music_searchFailed());
			}
		} finally {
			if (request === artistRequest) artistsLoading = false;
		}
	}

	async function loadAlbums(reset: boolean): Promise<void> {
		const request = ++albumRequest;
		const params = listParams(
			{
				offset: String(reset ? 0 : albums.length),
				limit: String(PAGE_SIZE)
			},
			ALBUM_SORTS.includes(sortField) ? sortField : 'artist-asc'
		);
		if (browse === 'albums' && releaseFilter !== 'all') params.set('release', releaseFilter);
		albumsLoading = true;
		if (reset) albums = [];
		try {
			const response = await fetch(withBase(`/api/music/albums?${params}`));
			const body = await response.json().catch(() => ({}));
			if (request !== albumRequest) return;
			if (!response.ok) {
				toasts.error(body.error ?? m.music_searchFailed());
				return;
			}
			albums = reset ? (body.albums ?? []) : [...albums, ...(body.albums ?? [])];
			albumsTotal = body.total ?? albums.length;
			albumsHasMore = Boolean(body.hasMore);
		} catch (err) {
			if (request === albumRequest) {
				toasts.error(err instanceof Error ? err.message : m.music_searchFailed());
			}
		} finally {
			if (request === albumRequest) albumsLoading = false;
		}
	}

	// Songs use the same windowed contract: the first page arrives with the
	// page when the URL opens on this tab, and the sentinel asks for the next
	// one from here on.
	let songs = $state<TrackTableRow[]>(
		initialRows?.tab === 'songs' ? (initialRows.rows as TrackTableRow[]) : []
	);
	let songsTotal = $state(initialRows?.tab === 'songs' ? initialRows.total : 0);
	let songsHasMore = $state(initialRows?.tab === 'songs' ? initialRows.hasMore : false);
	let songsLoading = $state(false);
	let songTimer: ReturnType<typeof setTimeout> | null = null;
	let songRequest = 0;

	async function loadSongs(reset: boolean) {
		const request = ++songRequest;
		const offset = reset ? 0 : songs.length;
		const params = new SvelteURLSearchParams({
			offset: String(offset),
			limit: '90',
			file: fileFilter,
			sort: SONG_SORTS.includes(sortField) ? sortField : 'title-asc'
		});
		if (searchQuery.trim()) params.set('q', searchQuery.trim());
		if (libraryFilter !== 'all') params.set('libraryId', libraryFilter);
		if (qualityFilter !== 'all') params.set('quality', qualityFilter);
		songsLoading = true;
		if (reset) songs = [];
		try {
			const response = await fetch(withBase(`/api/music/tracks?${params}`));
			const body = await response.json().catch(() => ({}));
			if (request !== songRequest) return;
			if (!response.ok) {
				toasts.error(body.error ?? m.music_searchFailed());
				return;
			}
			songs = reset ? (body.tracks ?? []) : [...songs, ...(body.tracks ?? [])];
			songsTotal = body.total ?? songs.length;
			songsHasMore = Boolean(body.hasMore);
		} catch (err) {
			if (request === songRequest) {
				toasts.error(err instanceof Error ? err.message : m.music_searchFailed());
			}
		} finally {
			if (request === songRequest) songsLoading = false;
		}
	}

	$effect(() => {
		void browse;
		void searchQuery;
		void fileFilter;
		void sortField;
		void libraryFilter;
		void qualityFilter;
		if (typeof window === 'undefined') return;
		if (browse !== 'songs' && !searchQuery.trim()) return;
		if (skipFirstSongsFetch) {
			skipFirstSongsFetch = false;
			return;
		}
		if (songTimer) clearTimeout(songTimer);
		songTimer = setTimeout(() => void loadSongs(true), 250);
		return () => {
			if (songTimer) clearTimeout(songTimer);
		};
	});

	const searching = $derived(searchQuery.trim().length > 0);

	// One query, three sources. In search mode every level asks the server for
	// its own window; in browse mode only the active tab does.
	$effect(() => {
		void browse;
		void searchQuery;
		void fileFilter;
		void monitorFilter;
		void libraryFilter;
		void qualityFilter;
		void sortField;
		if (typeof window === 'undefined') return;
		if (browse !== 'artists' && !searching) return;
		if (skipFirstArtistsFetch) {
			skipFirstArtistsFetch = false;
			return;
		}
		if (artistTimer) clearTimeout(artistTimer);
		artistTimer = setTimeout(() => void loadArtists(true), 250);
		return () => {
			if (artistTimer) clearTimeout(artistTimer);
		};
	});

	$effect(() => {
		void browse;
		void searchQuery;
		void fileFilter;
		void monitorFilter;
		void libraryFilter;
		void qualityFilter;
		void sortField;
		void releaseFilter;
		if (typeof window === 'undefined') return;
		if (browse !== 'albums' && !searching) return;
		if (skipFirstAlbumsFetch) {
			skipFirstAlbumsFetch = false;
			return;
		}
		if (albumTimer) clearTimeout(albumTimer);
		albumTimer = setTimeout(() => void loadAlbums(true), 250);
		return () => {
			if (albumTimer) clearTimeout(albumTimer);
		};
	});

	// A sort from another tab is not valid here (songs have no name-asc);
	// falling back keeps the query accepted instead of a 400.
	$effect(() => {
		void browse;
		if (!sortOptions.some((option) => option.value === sortField)) {
			sortField = defaultSort(browse);
		}
	});

	// Each list pages at the source; one sentinel asks every visible list for
	// its next window.
	const hasMoreRows = $derived(
		searching
			? songsHasMore || artistsHasMore || albumsHasMore
			: browse === 'songs'
				? songsHasMore
				: browse === 'albums'
					? albumsHasMore
					: artistsHasMore
	);

	function loadMoreRows() {
		if ((searching || browse === 'songs') && songsHasMore && !songsLoading) {
			void loadSongs(false);
		}
		if ((searching || browse === 'artists') && artistsHasMore && !artistsLoading) {
			void loadArtists(false);
		}
		if ((searching || browse === 'albums') && albumsHasMore && !albumsLoading) {
			void loadAlbums(false);
		}
	}

	function defaultSort(view: Browse): string {
		if (view === 'songs') return 'title-asc';
		if (view === 'albums') return 'artist-asc';
		return 'name-asc';
	}

	const sortOptions = $derived.by(() => {
		if (browse === 'songs') {
			return [
				{ value: 'title-asc', label: m.music_sortTitleAsc() },
				{ value: 'artist-asc', label: m.music_sortArtistAsc() },
				{ value: 'album-asc', label: m.music_sortAlbumAsc() },
				{ value: 'duration-desc', label: m.music_sortDurationDesc() }
			];
		}
		if (browse === 'albums') {
			return [
				{ value: 'artist-asc', label: m.music_sortArtistAsc() },
				{ value: 'title-asc', label: m.music_sortTitleAsc() },
				{ value: 'year-desc', label: m.music_sortYearDesc() },
				{ value: 'year-asc', label: m.music_sortYearAsc() },
				{ value: 'tracks-desc', label: m.music_sortTracksDesc() },
				{ value: 'size-desc', label: m.library_movies_sortSizeDesc() },
				{ value: 'size-asc', label: m.library_movies_sortSizeAsc() }
			];
		}
		return [
			{ value: 'name-asc', label: m.music_sortNameAsc() },
			{ value: 'name-desc', label: m.music_sortNameDesc() },
			{ value: 'albums-desc', label: m.music_sortAlbumsDesc() },
			{ value: 'missing-desc', label: m.music_sortMissingDesc() }
		];
	});

	const filterOptions = $derived.by(
		(): Array<{ key: string; label: string; options: { value: string; label: string }[] }> => {
			const options: Array<{
				key: string;
				label: string;
				options: { value: string; label: string }[];
			}> = [
				{
					key: 'file',
					label: m.music_filterFile(),
					options: [
						{ value: 'all', label: m.common_all() },
						{ value: 'downloaded', label: m.common_downloaded() },
						{ value: 'missing', label: m.common_missing() }
					]
				}
			];
			if (browse === 'albums') {
				options.unshift({
					key: 'release',
					label: m.music_typeLabel(),
					options: [
						{ value: 'all', label: m.common_all() },
						{ value: 'Album', label: m.music_tabAlbum() },
						{ value: 'EP', label: m.music_releaseTypeEp() },
						{ value: 'Single', label: m.music_releaseTypeSingle() }
					]
				});
			}
			// Only the top-level page widens: a custom library's view stays its own.
			// The drawer treats 'all' as unfiltered, so that is the default here.
			if (defaultScope !== 'all' && (scopedLibrary?.isDefault ?? true)) {
				options.push({
					key: 'library',
					label: m.library_movies_filterLibrary(),
					options: [
						{
							value: 'all',
							label: data.libraries.find((entry) => entry.id === defaultScope)?.name ?? ''
						},
						{ value: 'every', label: m.library_allLibraries() }
					]
				});
			}
			options.push({
				key: 'quality',
				label: m.library_movies_filterQualityProfile(),
				options: [
					{ value: 'all', label: m.common_all() },
					...data.qualityProfiles.map((profile) => ({
						value: profile.id,
						label: profile.isDefault
							? m.library_movies_profileDefault({ name: profile.name })
							: profile.name
					}))
				]
			});
			if (browse !== 'songs') {
				options.push({
					key: 'monitor',
					label: m.music_filterMonitoring(),
					options: [
						{ value: 'all', label: m.common_all() },
						{ value: 'monitored', label: m.common_monitored() },
						{ value: 'unmonitored', label: m.common_unmonitored() }
					]
				});
			}
			return options;
		}
	);

	const activeFilterCount = $derived(
		(browse === 'albums' && releaseFilter !== 'all' ? 1 : 0) +
			(fileFilter === 'all' ? 0 : 1) +
			(monitorFilter === 'all' ? 0 : 1) +
			(libraryFilter === 'all' && defaultScope !== 'all' ? 1 : 0) +
			(qualityFilter === 'all' ? 0 : 1)
	);

	const browseLabel = $derived(
		browse === 'albums'
			? m.music_tabAlbums()
			: browse === 'songs'
				? m.music_tabSongs()
				: m.music_tabArtists()
	);
	const browseCount = $derived(
		browse === 'albums' ? albumsTotal : browse === 'songs' ? songsTotal : artistsTotal
	);

	// Keep the view in the URL so a reload and the detail page's back link land on
	// the same slice. `replaceState`, not `goto`: filtering is not navigation.
	$effect(() => {
		if (typeof window === 'undefined') return;
		const params = new SvelteURLSearchParams();
		if (browse !== 'artists') params.set('type', browse);
		if (searchQuery.trim()) params.set('q', searchQuery.trim());
		if (fileFilter !== 'all') params.set('file', fileFilter);
		if (monitorFilter !== 'all') params.set('monitor', monitorFilter);
		const libraryParam = musicScopeParam(libraryFilter, data.libraries);
		if (libraryParam) params.set('library', libraryParam);
		if (qualityFilter !== 'all') params.set('quality', qualityFilter);
		if (browse === 'albums' && releaseFilter !== 'all') params.set('release', releaseFilter);
		if (sortField !== sortOptions[0]?.value) params.set('sort', sortField);
		const next = params.toString();
		const current = window.location.search.replace(/^\?/, '');
		if (next !== current) replaceState(withBase(`/library/music${next ? `?${next}` : ''}`), {});
	});

	function clearFilters() {
		fileFilter = 'all';
		monitorFilter = 'all';
		// A sidebar library stays put; only "All" returns to the default.
		if (libraryFilter === 'all') libraryFilter = defaultScope;
		qualityFilter = 'all';
		releaseFilter = 'all';
	}

	/** The ids behind the current filters, not only the rows on screen. */
	async function idsForList(): Promise<string[]> {
		if (browse === 'songs') return [];
		const endpoint = browse === 'artists' ? '/api/music/artists' : '/api/music/albums';
		const sorts = browse === 'artists' ? ARTIST_SORTS : ALBUM_SORTS;
		const params = listParams(
			{ idsOnly: '1' },
			sorts.includes(sortField) ? sortField : browse === 'artists' ? 'name-asc' : 'artist-asc'
		);
		if (browse === 'albums' && releaseFilter !== 'all') params.set('release', releaseFilter);
		const response = await fetch(withBase(`${endpoint}?${params}`));
		const body = await response.json().catch(() => ({}));
		if (!response.ok) {
			toasts.error(body.error ?? m.music_searchFailed());
			return [];
		}
		return body.ids ?? [];
	}

	/** Reload the visible lists after a write; the page load only carries counts. */
	async function refreshAfterChange() {
		await invalidateAll();
		if (browse === 'artists' || searching) void loadArtists(true);
		if (browse === 'albums' || searching) void loadAlbums(true);
		if (browse === 'songs' || searching) void loadSongs(true);
	}

	/** Header button: select → select all matching → done. */
	async function cycleSelection() {
		if (!selection.mode) {
			selection.cycle([]);
			return;
		}
		if (selection.count < browseCount) {
			// Done or Escape during the fetch must win: never select behind a closed mode.
			await selection.selectAllWhenLoaded(async () => (await idsForList()).map((id) => ({ id })));
			return;
		}
		selection.clear();
	}

	async function setMonitored(ids: string[], monitored: boolean): Promise<boolean> {
		if (ids.length === 0) return true;
		// The API takes at most 500 ids per call; the filtered shelf can be larger.
		for (let index = 0; index < ids.length; index += 500) {
			const response = await fetch(withBase('/api/music/albums'), {
				method: 'PATCH',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ ids: ids.slice(index, index + 500), monitored })
			});
			if (!response.ok) {
				const body = await response.json().catch(() => ({}));
				toasts.error(body.details ?? body.error ?? m.common_failedToSave());
				return false;
			}
		}
		return true;
	}

	async function setArtistsMonitored(ids: string[], monitored: boolean): Promise<boolean> {
		if (ids.length === 0) return true;
		for (let index = 0; index < ids.length; index += 500) {
			const response = await fetch(withBase('/api/music/artists'), {
				method: 'PATCH',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ ids: ids.slice(index, index + 500), monitored })
			});
			if (!response.ok) {
				const body = await response.json().catch(() => ({}));
				toasts.error(body.details ?? body.error ?? m.common_failedToSave());
				return false;
			}
		}
		return true;
	}

	async function handleMonitorAll(monitored: boolean) {
		const ids = await idsForList();
		if (ids.length === 0) return;
		const ok =
			browse === 'artists'
				? await setArtistsMonitored(ids, monitored)
				: await setMonitored(ids, monitored);
		if (ok) await refreshAfterChange();
	}

	async function toggleAlbumMonitored(id: string) {
		const album = albums.find((entry) => entry.id === id);
		if (!album) return;
		const monitored = !album.monitored;
		if (!(await setMonitored([id], monitored))) return;
		toastMonitored(album.title, monitored);
		await refreshAfterChange();
	}

	async function toggleArtistMonitored(id: string) {
		const artist = artists.find((entry) => entry.id === id);
		if (!artist) return;
		const monitored = !artist.monitored;
		if (!(await setArtistsMonitored([id], monitored))) return;
		toastMonitored(artist.name, monitored);
		await refreshAfterChange();
	}

	function toastMonitored(name: string, monitored: boolean) {
		toasts.success(monitored ? m.music_nowMonitored({ name }) : m.music_nowUnmonitored({ name }));
	}

	/** The row being deleted; null while the dialog is closed. */
	let deleteTarget = $state<{
		kind: 'artist' | 'album';
		id: string;
		name: string;
		hasFiles: boolean;
	} | null>(null);
	let deleting = $state(false);

	function askRemoveAlbum(id: string) {
		const album = albums.find((entry) => entry.id === id);
		if (!album) return;
		deleteTarget = {
			kind: 'album',
			id,
			name: album.title,
			hasFiles: Boolean(album.hasFile) || Boolean(album.streamSource)
		};
	}

	function askRemoveArtist(id: string) {
		const artist = artists.find((entry) => entry.id === id);
		if (!artist) return;
		deleteTarget = {
			kind: 'artist',
			id,
			name: artist.name,
			hasFiles: artist.inLibraryCount > 0
		};
	}

	async function confirmRemove(deleteFiles: boolean, removeFromLibrary: boolean) {
		const target = deleteTarget;
		if (!target || deleting) return;
		deleting = true;
		try {
			const params = new SvelteURLSearchParams({
				deleteFiles: String(deleteFiles),
				removeFromLibrary: String(removeFromLibrary)
			});
			const path = target.kind === 'artist' ? 'artists' : 'albums';
			const response = await fetch(withBase(`/api/music/${path}/${target.id}?${params}`), {
				method: 'DELETE'
			});
			if (!response.ok) {
				const body = await response.json().catch(() => ({}));
				toasts.error(body.details ?? body.error ?? m.common_failedToSave());
				return;
			}
			if (removeFromLibrary) {
				toasts.success(
					target.kind === 'artist'
						? m.music_removedArtist({ name: target.name })
						: m.music_removedAlbum({ title: target.name })
				);
			} else if (deleteFiles) {
				toasts.success(
					target.kind === 'artist' ? m.music_artistFilesDeleted() : m.music_albumFilesDeleted()
				);
			} else {
				toasts.success(m.library_filesUnmatched());
			}
			deleteTarget = null;
			await refreshAfterChange();
		} catch (err) {
			toasts.error(err instanceof Error ? err.message : m.common_failedToSave());
		} finally {
			deleting = false;
		}
	}

	/** Manual grab opens over the list; the row's own page is never visited. */
	let albumSearchTarget = $state<{ id: string; title: string; artistName: string } | null>(null);
	let artistSearchTarget = $state<{ id: string; name: string } | null>(null);

	function openArtistSearch(id: string) {
		const artist = artists.find((entry) => entry.id === id);
		if (artist) artistSearchTarget = { id, name: artist.name };
	}

	/** Song rows search their album - the unit acquisition actually acts on. */
	const busySongIds = new SvelteSet<string>();
	let songSearch = $state<{
		trackId: string;
		trackTitle: string;
		albumId: string;
		albumTitle: string;
		artistName: string;
	} | null>(null);

	const songRow = (id: string) => songs.find((entry) => entry.id === id)!;

	function openSongSearch(track: TrackTableRow) {
		songSearch = {
			trackId: track.id,
			trackTitle: track.title,
			albumId: track.albumId,
			albumTitle: track.albumTitle,
			artistName: track.artistName
		};
	}

	// Row changes are applied in place: reloading would drop the scroll position.
	async function toggleSongMonitored(track: { id: string }, monitored: boolean) {
		if (busySongIds.has(track.id)) return;
		busySongIds.add(track.id);
		try {
			const response = await fetch(withBase(`/api/music/tracks/${track.id}`), {
				method: 'PATCH',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ monitored })
			});
			if (!response.ok) {
				const body = await response.json().catch(() => ({}));
				toasts.error(body.details ?? body.error ?? m.common_failedToSave());
				return;
			}
			songs = songs.map((entry) => (entry.id === track.id ? { ...entry, monitored } : entry));
			toastMonitored(songRow(track.id).title, monitored);
		} catch (err) {
			toasts.error(err instanceof Error ? err.message : m.common_failedToSave());
		} finally {
			busySongIds.delete(track.id);
		}
	}

	let songFileTarget = $state<{ trackId: string; fileId: string; name: string } | null>(null);
	let deletingSongFile = $state(false);

	function askDeleteSongFile(track: { id: string }) {
		const song = songRow(track.id);
		if (song.file) songFileTarget = { trackId: song.id, fileId: song.file.id, name: song.title };
	}

	async function deleteSongFile(deleteFiles: boolean) {
		const target = songFileTarget;
		if (!target || deletingSongFile) return;
		deletingSongFile = true;
		try {
			const response = await fetch(
				withBase(`/api/music/files/${target.fileId}${deleteFiles ? '' : '?unmatch=true'}`),
				{ method: 'DELETE' }
			);
			if (!response.ok) {
				const body = await response.json().catch(() => ({}));
				toasts.error(body.details ?? body.error ?? m.common_failedToSave());
				return;
			}
			songs = songs.map((entry) =>
				entry.id === target.trackId ? { ...entry, hasFile: false, file: null } : entry
			);
			toasts.success(deleteFiles ? m.music_songFileDeleted() : m.library_filesUnmatched());
			songFileTarget = null;
		} catch (err) {
			toasts.error(err instanceof Error ? err.message : m.common_failedToSave());
		} finally {
			deletingSongFile = false;
		}
	}

	async function autoSearchSong(track: TrackTableRow) {
		if (busySongIds.has(track.id)) return;
		busySongIds.add(track.id);
		try {
			const response = await fetch(withBase(`/api/music/albums/${track.albumId}/auto-search`), {
				method: 'POST'
			});
			const body = await response.json().catch(() => ({}));
			if (body.grabbed) {
				toasts.success(m.music_grabbed({ title: body.release ?? track.albumTitle }));
				await refreshAfterChange();
			} else {
				toasts.info(body.error ?? m.music_noReleases());
			}
		} catch (err) {
			toasts.error(err instanceof Error ? err.message : m.music_searchFailed());
		} finally {
			busySongIds.delete(track.id);
		}
	}

	async function searchAlbum(id: string) {
		try {
			const response = await fetch(withBase(`/api/music/albums/${id}/auto-search`), {
				method: 'POST'
			});
			const body = await response.json().catch(() => ({}));
			if (body.grabbed) {
				toasts.success(m.music_grabbed({ title: body.release ?? albumTitle(id) }));
				await refreshAfterChange();
			} else {
				toasts.info(body.error ?? m.music_noReleases());
			}
		} catch (err) {
			toasts.error(err instanceof Error ? err.message : m.music_searchFailed());
		}
	}

	function albumTitle(id: string): string {
		return albums.find((album) => album.id === id)?.title ?? '';
	}

	function openAlbumSearch(id: string) {
		const album = albums.find((entry) => entry.id === id);
		if (album) albumSearchTarget = { id, title: album.title, artistName: album.artistName };
	}

	/** Auto-grab for an artist: every album without a file, a few per request. */
	async function searchDiscography(id: string) {
		const artist = artists.find((entry) => entry.id === id);
		if (artist && artist.inLibraryCount >= artist.albumCount) {
			toasts.info(m.music_noMissing());
			return;
		}
		toasts.info(m.music_addSearching());
		const attempted = new SvelteSet<string>();
		let grabbed = 0;
		try {
			for (let batch = 0; batch < 12; batch += 1) {
				const response = await fetch(withBase(`/api/music/artists/${id}/search`), {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ limit: 5, excludeIds: [...attempted] })
				});
				const body = await response.json().catch(() => ({}));
				if (!response.ok) {
					toasts.error(body.details ?? body.error ?? m.music_searchFailed());
					return;
				}
				for (const entry of body.results ?? []) {
					if (entry?.albumId) attempted.add(entry.albumId);
				}
				grabbed += body.grabbed ?? 0;
				if (!body.remaining || !body.searched) break;
			}
			if (grabbed > 0) toasts.success(m.music_discographyGrabbed({ count: grabbed }));
			else toasts.info(m.music_noArtistReleases());
			await refreshAfterChange();
		} catch (err) {
			toasts.error(err instanceof Error ? err.message : m.music_searchFailed());
		}
	}

	function profileName(id: string | null | undefined): string | null {
		return data.qualityProfiles.find((profile) => profile.id === id)?.name ?? null;
	}

	const selection = createListSelection();
	const selectedIds = selection.ids;

	const emptyLibrary = $derived(data.counts.albums === 0);

	const selectable = $derived(browse !== 'songs' && isAdminUser);
	const bulkItemLabel = $derived(
		browse === 'artists'
			? selection.count === 1
				? m.music_tabArtist().toLowerCase()
				: m.music_tabArtists().toLowerCase()
			: selection.count === 1
				? m.music_tabAlbum().toLowerCase()
				: m.music_tabAlbums().toLowerCase()
	);

	let bulkLoading = $state(false);
	let bulkAction = $state<'monitor' | 'unmonitor' | 'quality' | 'delete' | 'grab' | null>(null);
	let removeSelectedOpen = $state(false);
	let qualityOpen = $state(false);

	async function bulkMonitor(monitored: boolean) {
		if (selection.count === 0) return;
		bulkLoading = true;
		bulkAction = monitored ? 'monitor' : 'unmonitor';
		try {
			const ids = [...selection.ids];
			const ok = await (browse === 'artists'
				? setArtistsMonitored(ids, monitored)
				: setMonitored(ids, monitored));
			if (ok) {
				selection.clear();
				await refreshAfterChange();
			}
		} finally {
			bulkLoading = false;
			bulkAction = null;
		}
	}

	/**
	 * Grab the best release for every selected album.
	 *
	 * Batched: the server answers a window of albums per request and says how
	 * many are left, so a hundred-row selection does not sit on one request that
	 * the proxy or the browser will time out.
	 */
	/**
	 * Grab the best release for a batch of albums, ten at a time.
	 *
	 * The server answers a window of albums and says how many are left, so a
	 * hundred-row selection does not ride one request the proxy will time out.
	 * Returns how many were actually grabbed.
	 */
	async function grabAlbums(ids: string[]): Promise<number> {
		let grabbed = 0;
		let offset = 0;
		for (;;) {
			const response = await fetch(withBase('/api/music/albums/auto-search'), {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ ids, offset, limit: 10 })
			});
			const body = await response.json().catch(() => ({}));
			if (!response.ok) {
				toasts.error(body.error ?? m.music_searchFailed());
				break;
			}
			grabbed += body.grabbed ?? 0;
			if (body.nextOffset === null || body.nextOffset === undefined) break;
			offset = body.nextOffset;
		}
		return grabbed;
	}

	async function bulkGrab() {
		const ids = [...selection.ids];
		if (ids.length === 0) return;
		bulkLoading = true;
		bulkAction = 'grab';
		try {
			const grabbed = await grabAlbums(ids);
			toasts.success(m.music_bulkGrabbed({ count: grabbed, total: ids.length }));
			selection.clear();
			await refreshAfterChange();
		} catch (err) {
			toasts.error(err instanceof Error ? err.message : m.music_searchFailed());
		} finally {
			bulkLoading = false;
			bulkAction = null;
		}
	}

	async function bulkQuality(profileId: string | null) {
		const ids = [...selection.ids];
		if (ids.length === 0) return;
		bulkLoading = true;
		bulkAction = 'quality';
		try {
			const response = await fetch(
				browse === 'artists' ? withBase('/api/music/artists') : withBase('/api/music/albums'),
				{
					method: 'PATCH',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ ids, qualityProfileId: profileId })
				}
			);
			const body = await response.json().catch(() => ({}));
			if (!response.ok) {
				toasts.error(body.details ?? body.error ?? m.common_failedToSave());
				return;
			}
			qualityOpen = false;
			selection.clear();
			await refreshAfterChange();
		} catch (err) {
			toasts.error(err instanceof Error ? err.message : m.common_failedToSave());
		} finally {
			bulkLoading = false;
			bulkAction = null;
		}
	}

	async function bulkRemoveSelected(deleteFiles: boolean, removeFromLibrary: boolean) {
		const ids = [...selection.ids];
		if (ids.length === 0) return;
		bulkLoading = true;
		bulkAction = 'delete';
		try {
			let removed = 0;
			for (const id of ids) {
				const params = `deleteFiles=${deleteFiles}&removeFromLibrary=${removeFromLibrary}`;
				const path = browse === 'artists' ? 'artists' : 'albums';
				const endpoint = `/api/music/${path}/${id}?${params}`;
				const response = await fetch(withBase(endpoint), { method: 'DELETE' });
				if (response.ok) removed += 1;
			}
			removeSelectedOpen = false;
			selection.clear();
			if (removed === ids.length) {
				toasts.success(
					removeFromLibrary
						? m.music_removedSelected({ count: removed })
						: deleteFiles
							? m.music_selectedFilesDeleted({ count: removed })
							: m.library_filesUnmatched()
				);
			} else {
				toasts.error(m.common_failedToSave());
			}
			await refreshAfterChange();
		} finally {
			bulkLoading = false;
			bulkAction = null;
		}
	}
</script>

<svelte:head><title>{m.nav_music()} · Cinephage</title></svelte:head>
<svelte:window onkeydown={selection.handleKeydown} />

{#snippet songList()}
	<div class="overflow-hidden rounded-lg border border-base-300 bg-base-100">
		<TrackList
			tracks={songs}
			embedded
			acrossAlbums
			onTrackMonitorToggle={isAdminUser ? toggleSongMonitored : undefined}
			onAutoSearch={isAdminUser ? (track) => void autoSearchSong(songRow(track.id)) : undefined}
			onOpenSearch={isAdminUser ? (track) => openSongSearch(songRow(track.id)) : undefined}
			onDeleteFile={isAdminUser ? askDeleteSongFile : undefined}
			busyTrackIds={busySongIds}
		/>
	</div>
{/snippet}

<div class="min-h-screen bg-base-100 pb-20">
	<LibraryListHeader
		title={scopedLibrary && !scopedLibrary.isDefault ? scopedLibrary.name : m.nav_music()}
		total={browseCount}
		totalUnfiltered={browseCount}
		ofTotalLabel=""
		searchPlaceholder={m.music_searchEverything()}
		clearSearchLabel={m.library_movies_clearSearch()}
		bind:searchQuery
		viewMode={viewPreferences.viewMode}
		switchToGridLabel={m.library_movies_switchToGrid()}
		switchToListLabel={m.library_movies_switchToList()}
		onToggleView={() => viewPreferences.toggleViewMode()}
		{activeFilterCount}
		filterLabel={m.library_drawer_title()}
		onOpenFilters={() => (drawerOpen = true)}
	>
		{#snippet notice()}
			{#if data.library && data.library.rootFolderCount === 0}
				<span class="hidden text-xs text-warning sm:inline">{m.music_noRootFolder()}</span>
			{/if}
			{#if data.scanIssueCount > 0}
				<a
					class="hidden text-xs text-warning hover:underline sm:inline"
					href={resolve('library/music/scan-issues')}
				>
					{m.music_scanIssuesBanner({ count: data.scanIssueCount })}
				</a>
			{/if}
		{/snippet}

		{#snippet actions()}
			<a class="btn gap-1.5 btn-ghost btn-xs sm:btn-sm" href={withBase('/library/music/your-list')}>
				<Sparkles class="h-4 w-4" />
				<span class="hidden xl:inline">{m.music_yourList()}</span>
			</a>

			{#if isAdminUser}
				<button class="btn gap-1.5 btn-primary btn-xs sm:btn-sm" onclick={() => (addOpen = true)}>
					<Plus class="h-4 w-4" />
					<span class="hidden xl:inline">{m.music_addMusic()}</span>
				</button>
			{/if}

			{#if selectable}
				<LibrarySelectControls
					mode={selection.mode}
					allSelected={selection.mode && selection.count >= browseCount}
					onCycle={() => void cycleSelection()}
					onExit={selection.clear}
				/>
			{/if}

			<div class="dropdown dropdown-end">
				<div
					tabindex="0"
					role="button"
					class="btn gap-1.5 btn-ghost btn-xs sm:btn-sm"
					aria-label={m.music_typeLabel()}
				>
					{#if browse === 'albums'}
						<Disc3 class="h-4 w-4" />
					{:else if browse === 'songs'}
						<EighthNotes class="h-4 w-4" />
					{:else}
						<Mic2 class="h-4 w-4" />
					{/if}
					<span class="hidden xl:inline">{browseLabel}</span>
					<ChevronDown class="hidden h-3 w-3 sm:block" />
				</div>
				<ul
					class="dropdown-content menu z-50 mt-2 w-44 rounded-box border border-base-300 bg-base-100 p-2 shadow-xl"
				>
					{#each [{ value: 'artists', label: m.music_tabArtists() }, { value: 'albums', label: m.music_tabAlbums() }, { value: 'songs', label: m.music_tabSongs() }] as option (option.value)}
						<li>
							<button
								class={browse === option.value ? 'menu-active' : ''}
								onclick={() => {
									browse = option.value as Browse;
									sortField = defaultSort(option.value as Browse);
									selection.clear();
								}}
							>
								{option.label}
							</button>
						</li>
					{/each}
				</ul>
			</div>

			<div class="dropdown dropdown-end">
				{#if isAdminUser && browse !== 'songs'}
					<div
						tabindex="0"
						role="button"
						class="btn gap-1.5 btn-ghost btn-xs sm:btn-sm"
						aria-label={m.music_monitoringActions()}
					>
						<Eye class="h-4 w-4" />
						<span class="hidden xl:inline">{m.nav_monitoring()}</span>
						<ChevronDown class="hidden h-3 w-3 sm:block" />
					</div>
					<ul
						class="dropdown-content menu z-50 mt-2 w-44 rounded-box border border-base-300 bg-base-100 p-2 shadow-xl"
					>
						<li>
							<button onclick={() => handleMonitorAll(true)}>
								<Eye class="h-4 w-4" />
								{m.library_movies_monitorAll()}
							</button>
						</li>
						<li>
							<button onclick={() => handleMonitorAll(false)}>
								<EyeOff class="h-4 w-4" />
								{m.library_movies_unmonitorAll()}
							</button>
						</li>
					</ul>
				{/if}
			</div>
		{/snippet}
	</LibraryListHeader>

	<!-- On a phone the header has no room left for it: it hid the title. -->
	{#if data.scanIssueCount > 0}
		<a
			class="block px-4 pt-3 text-sm text-warning hover:underline sm:hidden"
			href={resolve('library/music/scan-issues')}
		>
			{m.music_scanIssuesBanner({ count: data.scanIssueCount })}
		</a>
	{/if}

	<!-- Main content -->
	<main class="w-full px-4 pt-4 pb-8 md:py-8">
		{#if emptyLibrary}
			<div class="flex flex-col items-center justify-center py-20 text-center opacity-50">
				<EighthNotes class="mb-4 h-20 w-20" />
				<p class="text-2xl font-bold">{m.music_emptyTitle()}</p>
				<p class="mt-2">{m.music_emptyHint()}</p>
				<a href={resolvePath('/discover?type=music')} class="btn mt-6 btn-primary">
					{m.music_discoverMusic()}
				</a>
			</div>
		{:else if searching}
			<!-- One query, every level. A section appears only when it has matches. -->
			{#if artistsTotal > 0}
				<section class="mb-8">
					<div class="mb-3 flex items-center gap-2">
						<h2 class="font-semibold">{m.music_tabArtists()}</h2>
						<span class="badge badge-ghost badge-sm">{artistsTotal}</span>
					</div>
					{#if viewPreferences.viewMode === 'grid'}
						<ul
							class="grid grid-cols-3 gap-3 sm:grid-cols-4 sm:gap-4 md:grid-cols-5 lg:grid-cols-6 xl:grid-cols-7 2xl:grid-cols-9"
						>
							{#each artists as artist (artist.id)}
								<li>
									<LibraryMediaCard
										view={artistCardView(artist)}
										selectable={selectable && selection.mode}
										selected={selectedIds.has(artist.id)}
										onSelectChange={selection.toggle}
									/>
								</li>
							{/each}
						</ul>
					{:else}
						<LibraryMediaTable
							rows={artists.map((artist) =>
								artistRowView(artist, profileName(artist.effectiveProfileId))
							)}
							kind="artist"
							selectedItems={selectedIds}
							selectable={selectable && selection.mode}
							onSelectChange={selection.toggle}
							onMonitorToggle={isAdminUser ? toggleArtistMonitored : undefined}
							onAutoGrab={isAdminUser ? searchDiscography : undefined}
							onManualGrab={isAdminUser ? openArtistSearch : undefined}
							onDelete={isAdminUser ? askRemoveArtist : undefined}
						/>
					{/if}
				</section>
			{/if}

			{#if albumsTotal > 0}
				<section class="mb-8">
					<div class="mb-3 flex items-center gap-2">
						<h2 class="font-semibold">{m.music_tabAlbums()}</h2>
						<span class="badge badge-ghost badge-sm">{albumsTotal}</span>
					</div>
					{#if viewPreferences.viewMode === 'grid'}
						<ul
							class="grid grid-cols-3 gap-3 sm:grid-cols-4 sm:gap-4 md:grid-cols-5 lg:grid-cols-6 xl:grid-cols-7 2xl:grid-cols-9"
						>
							{#each albums as album (album.id)}
								<li>
									<LibraryMediaCard
										view={albumCardView(album)}
										selectable={selectable && selection.mode}
										selected={selectedIds.has(album.id)}
										onSelectChange={selection.toggle}
									/>
								</li>
							{/each}
						</ul>
					{:else}
						<LibraryMediaTable
							rows={albums.map((album) => albumRowView(album))}
							kind="album"
							selectedItems={selectedIds}
							selectable={selectable && selection.mode}
							onSelectChange={selection.toggle}
							columnLabels={{ quality: m.music_typeLabel() }}
							onMonitorToggle={isAdminUser ? toggleAlbumMonitored : undefined}
							onAutoGrab={isAdminUser ? searchAlbum : undefined}
							onManualGrab={isAdminUser ? openAlbumSearch : undefined}
							onDelete={isAdminUser ? askRemoveAlbum : undefined}
						/>
					{/if}
				</section>
			{/if}

			{#if songsTotal > 0}
				<section class="mb-8">
					<div class="mb-3 flex items-center gap-2">
						<h2 class="font-semibold">{m.music_tabSongs()}</h2>
						<span class="badge badge-ghost badge-sm">{songsTotal}</span>
					</div>
					{@render songList()}
				</section>
			{/if}

			{#if artistsTotal === 0 && albumsTotal === 0 && songsTotal === 0 && !songsLoading && !artistsLoading && !albumsLoading}
				<div class="flex flex-col items-center justify-center py-20 text-center">
					<div class="opacity-50">
						<Search class="mx-auto mb-4 h-16 w-16" />
						<p class="text-2xl font-bold">{m.music_noSearchMatch({ query: searchQuery })}</p>
						<p class="mt-2">{m.music_tryDifferentFilter()}</p>
					</div>
					<div class="mt-6 flex gap-3">
						<button class="btn btn-ghost" onclick={() => (searchQuery = '')}>
							{m.library_movies_clearSearchBtn()}
						</button>
						<a
							href={resolvePath(`/discover?type=music&q=${encodeURIComponent(searchQuery)}`)}
							class="btn btn-primary"
						>
							{m.music_searchInDiscover()}
						</a>
					</div>
				</div>
			{/if}
		{:else if browse === 'songs'}
			{#if songs.length === 0 && !songsLoading}
				<div class="flex flex-col items-center justify-center py-20 text-center opacity-50">
					<EighthNotes class="mb-4 h-20 w-20" />
					<p class="text-2xl font-bold">{m.music_noFilterMatch()}</p>
					<button class="btn mt-6 btn-primary" onclick={clearFilters}>
						{m.library_movies_clearFilters()}
					</button>
				</div>
			{:else}
				<div class="animate-in fade-in slide-in-from-bottom-4 duration-500">
					{@render songList()}
				</div>
			{/if}
		{:else if browse === 'albums'}
			{#if albumsTotal === 0 && !albumsLoading}
				<div class="flex flex-col items-center justify-center py-20 text-center opacity-50">
					<EighthNotes class="mb-4 h-20 w-20" />
					<p class="text-2xl font-bold">{m.music_noFilterMatch()}</p>
					<p class="mt-2">{m.music_tryDifferentFilter()}</p>
					<button class="btn mt-6 btn-primary" onclick={clearFilters}>
						{m.library_movies_clearFilters()}
					</button>
				</div>
			{:else}
				<div class="animate-in fade-in slide-in-from-bottom-4 duration-500">
					{#if viewPreferences.viewMode === 'grid'}
						<ul
							class="grid grid-cols-3 gap-3 sm:grid-cols-4 sm:gap-4 md:grid-cols-5 lg:grid-cols-6 xl:grid-cols-7 2xl:grid-cols-9"
						>
							{#each albums as album (album.id)}
								<li>
									<LibraryMediaCard
										view={albumCardView(album)}
										selectable={selectable && selection.mode}
										selected={selectedIds.has(album.id)}
										onSelectChange={selection.toggle}
									/>
								</li>
							{/each}
						</ul>
					{:else}
						<LibraryMediaTable
							rows={albums.map((album) => albumRowView(album))}
							kind="album"
							selectedItems={selectedIds}
							selectable={selectable && selection.mode}
							onSelectChange={selection.toggle}
							columnLabels={{ quality: m.music_typeLabel() }}
							onMonitorToggle={isAdminUser ? toggleAlbumMonitored : undefined}
							onAutoGrab={isAdminUser ? searchAlbum : undefined}
							onManualGrab={isAdminUser ? openAlbumSearch : undefined}
							onDelete={isAdminUser ? askRemoveAlbum : undefined}
						/>
					{/if}
				</div>
			{/if}
		{:else}
			{#if artistsTotal === 0 && !artistsLoading}
				<div class="flex flex-col items-center justify-center py-20 text-center opacity-50">
					<Mic2 class="mb-4 h-20 w-20" />
					<p class="text-2xl font-bold">{m.music_noFilterMatch()}</p>
					<p class="mt-2">{m.music_tryDifferentFilter()}</p>
					<button class="btn mt-6 btn-primary" onclick={clearFilters}>
						{m.library_movies_clearFilters()}
					</button>
				</div>
			{:else}
				<div class="animate-in fade-in slide-in-from-bottom-4 duration-500">
					{#if viewPreferences.viewMode === 'grid'}
						<ul
							class="grid grid-cols-3 gap-3 sm:grid-cols-4 sm:gap-4 md:grid-cols-5 lg:grid-cols-6 xl:grid-cols-7 2xl:grid-cols-9"
						>
							{#each artists as artist (artist.id)}
								<li>
									<LibraryMediaCard
										view={artistCardView(artist)}
										selectable={selectable && selection.mode}
										selected={selectedIds.has(artist.id)}
										onSelectChange={selection.toggle}
									/>
								</li>
							{/each}
						</ul>
					{:else}
						<LibraryMediaTable
							rows={artists.map((artist) =>
								artistRowView(artist, profileName(artist.effectiveProfileId))
							)}
							kind="artist"
							selectedItems={selectedIds}
							selectable={selectable && selection.mode}
							onSelectChange={selection.toggle}
							onMonitorToggle={isAdminUser ? toggleArtistMonitored : undefined}
							onAutoGrab={isAdminUser ? searchDiscography : undefined}
							onManualGrab={isAdminUser ? openArtistSearch : undefined}
							onDelete={isAdminUser ? askRemoveArtist : undefined}
						/>
					{/if}
				</div>
			{/if}
		{/if}
		<InfiniteSentinel hasMore={hasMoreRows} onLoadMore={loadMoreRows} />
	</main>

	<LibraryBulkActionBar
		selectedCount={selection.count}
		loading={bulkLoading}
		currentAction={bulkAction}
		itemLabel={bulkItemLabel}
		onGrab={browse === 'albums' ? bulkGrab : undefined}
		onMonitor={() => bulkMonitor(true)}
		onUnmonitor={() => bulkMonitor(false)}
		onChangeQuality={() => (qualityOpen = true)}
		onDelete={() => (removeSelectedOpen = true)}
		onClear={selection.clear}
	/>

	<BulkQualityProfileModal
		open={qualityOpen}
		selectedCount={selection.count}
		qualityProfiles={data.qualityProfiles}
		saving={bulkLoading && bulkAction === 'quality'}
		itemLabel={bulkItemLabel}
		onSave={bulkQuality}
		onCancel={() => (qualityOpen = false)}
	/>

	<BulkDeleteModal
		open={removeSelectedOpen}
		selectedCount={selection.count}
		loading={bulkLoading}
		onConfirm={bulkRemoveSelected}
		onCancel={() => (removeSelectedOpen = false)}
	/>

	<DeleteConfirmationModal
		open={deleteTarget !== null}
		title={deleteTarget?.kind === 'album'
			? m.music_removeAlbum()
			: m.music_removeArtist({ name: deleteTarget?.name ?? '' })}
		itemName={deleteTarget?.name ?? ''}
		hasFiles={deleteTarget?.hasFiles ?? false}
		loading={deleting}
		onConfirm={confirmRemove}
		onCancel={() => (deleteTarget = null)}
	/>

	<DeleteConfirmationModal
		open={songFileTarget !== null}
		title={m.music_deleteFileTitle()}
		itemName={songFileTarget?.name ?? ''}
		allowRemoveFromLibrary={false}
		hasFiles={true}
		loading={deletingSongFile}
		onConfirm={deleteSongFile}
		onCancel={() => (songFileTarget = null)}
	/>

	<LibraryDrawer
		isOpen={drawerOpen}
		{sortOptions}
		{filterOptions}
		currentSort={sortField}
		currentFilters={{
			release: releaseFilter,
			file: fileFilter,
			monitor: monitorFilter,
			library: libraryFilter === 'all' && defaultScope !== 'all' ? 'every' : 'all',
			quality: qualityFilter
		}}
		onClose={() => (drawerOpen = false)}
		onSortChange={(value) => (sortField = value)}
		onFilterChange={(key, value) => {
			if (key === 'release') releaseFilter = value;
			if (key === 'file') fileFilter = value as FileFilter;
			if (key === 'monitor') monitorFilter = value as MonitorFilter;
			if (key === 'library') libraryFilter = value === 'every' ? 'all' : defaultScope;
			if (key === 'quality') qualityFilter = value;
		}}
		onClearFilters={clearFilters}
	/>
</div>

{#if songSearch}
	<MusicSearchModal
		open={songSearch !== null}
		albumId={songSearch.albumId}
		albumTitle={songSearch.albumTitle}
		artistName={songSearch.artistName}
		trackId={songSearch.trackId}
		trackTitle={songSearch.trackTitle}
		onClose={() => (songSearch = null)}
	/>
{/if}

{#if albumSearchTarget}
	<MusicSearchModal
		open
		albumId={albumSearchTarget.id}
		albumTitle={albumSearchTarget.title}
		artistName={albumSearchTarget.artistName}
		onClose={() => (albumSearchTarget = null)}
	/>
{/if}

<ArtistReleasesModal
	open={artistSearchTarget !== null}
	artistId={artistSearchTarget?.id ?? ''}
	artistName={artistSearchTarget?.name ?? ''}
	onClose={() => (artistSearchTarget = null)}
/>

<MusicAddModal
	open={addOpen}
	onClose={() => (addOpen = false)}
	libraryId={scopedLibrary?.id ?? data.library?.id ?? null}
	defaultSearchOnAdd={scopedLibrary?.defaultSearchOnAdd ?? data.library?.defaultSearchOnAdd ?? true}
/>
