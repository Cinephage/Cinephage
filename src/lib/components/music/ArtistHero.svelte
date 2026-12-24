<script lang="ts">
	import { goto } from '$app/navigation';
	import { withBase } from '#lib/paths.js';
	import {
		Check,
		Compass,
		Download,
		EighthNotes,
		ExternalLink,
		Eye,
		EyeOff,
		Settings,
		Plus,
		RefreshCw,
		Trash2,
		Zap,
		Link,
		Unlink
	} from '@lucide/svelte';
	import * as m from '#lib/paraglide/messages.js';
	import DownloadingBadge from './DownloadingBadge.svelte';
	import { formatBytes, formatDisplayDateShort, formatDuration } from '#lib/utils/format.js';
	import { imageError } from '#lib/actions/image-error.js';
	import { resolvePath } from '#lib/utils/routing.js';
	import DetailActionBar from '#lib/components/library/DetailActionBar.svelte';
	import DetailMobileBar from '#lib/components/library/DetailMobileBar.svelte';
	import type { DetailAction } from '#lib/components/library/detail-actions.js';
	/** One circular-avatar row entry in {@link Props.similarArtists}. */
	interface ArtistHeroSimilarArtist {
		deezerId: number;
		name: string;
		imageUrl: string | null;
	}

	/** The artist row plus the counters the page already has; no card view-model. */
	interface ArtistHeroArtist {
		name: string;
		mbid?: string | null;
		artistType?: string | null;
		/** MusicBrainz genres - an array; artists drift between them. */
		genres?: string[] | null;
		country?: string | null;
		disambiguation?: string | null;
		added?: string | null;
		monitored?: boolean | null;
		/** Deezer's fan count; null/undefined on a MusicBrainz-sourced page. */
		fans?: number | null;
	}

	type Props = {
		artist: ArtistHeroArtist;
		/** The artist's own photo - Deezer's picture or a MusicBrainz-linked
		 *  Wikipedia one, both served through the local image cache. */
		imageUrl?: string | null;
		/** Album art, used only once `imageUrl` 404s - the way a series falls
		 *  back to a still when it has no poster of its own. */
		fallbackImageUrl?: string | null;
		albumCount: number;
		inLibraryCount: number;
		songCount?: number;
		/** The counts are a provider's listed releases (singles and all), not library albums. */
		listedReleases?: boolean;
		backHref?: string | null;
		backLabel?: string;
		/** Real browser back instead of always landing on backHref - see DetailActionBar. */
		onBack?: (event: MouseEvent) => void;
		sourceUrl?: string | null;
		/** The provider behind `sourceUrl`: the link says where it goes. */
		sourceLabel?: string;
		/** Deezer's own artist page, or a search when no confident match exists. */
		deezerUrl?: string | null;
		/** Deezer's id for this artist, when a confident match exists - the
		 *  "browse Deezer" option in the discover-source dropdown needs the raw
		 *  id, not the external deezerUrl above. */
		deezerArtistId?: number | null;
		readOnly?: boolean;
		onMonitorToggle?: (next: boolean) => void;
		monitorBusy?: boolean;
		onSearchDiscography?: () => void;
		searching?: boolean;
		searchProgressText?: string | null;
		onEdit?: (() => void) | null;
		onRemove?: (() => void) | null;
		onRefresh?: (() => void) | null;
		onImport?: (() => void) | null;
		refreshing?: boolean;
		/** Offered in the add menu while the artist has no MusicBrainz id. */
		onLinkMusicBrainz?: (() => void) | null;
		onUnlinkMusicBrainz?: (() => void) | null;
		/** Page-level controls that ride in the same bars (Discover's add button). */
		extraActions?: DetailAction[];
		/** Set on a catalog page whose artist is already in the library. */
		libraryHref?: string | null;
		/** Set on a catalog page whose artist is not yet in the library. */
		onAddToLibrary?: (() => void) | null;
		addToLibraryBusy?: boolean;
		/** The library artist whose downloads the header reports. Unset on Discover. */
		downloadsFor?: string | null;
		similarArtists?: ArtistHeroSimilarArtist[];
		/** Scoped to songs actually present (file or stream-shortcut), not the
		 *  whole discography - "how much is here", not "how much exists". */
		fileStats?: { count: number; sizeBytes: number; durationSeconds: number } | null;
	};

	let {
		artist,
		imageUrl = null,
		fallbackImageUrl = null,
		albumCount,
		inLibraryCount,
		songCount = 0,
		listedReleases = false,
		backHref = null,
		backLabel = m.nav_music(),
		onBack,
		sourceUrl = null,
		sourceLabel = 'MusicBrainz',
		deezerUrl = null,
		deezerArtistId = null,
		readOnly = false,
		onMonitorToggle,
		monitorBusy = false,
		onSearchDiscography,
		searching = false,
		searchProgressText = null,
		onEdit = null,
		onRemove = null,
		onRefresh = null,
		onImport = null,
		refreshing = false,
		onLinkMusicBrainz = null,
		onUnlinkMusicBrainz = null,
		extraActions = [],
		libraryHref = null,
		onAddToLibrary = null,
		addToLibraryBusy = false,
		downloadsFor = null,
		similarArtists = [],
		fileStats = null
	}: Props = $props();

	// The artist's own photo is tried first; a 404 there (no confident Deezer
	// match and no MusicBrainz/Wikipedia photo either) drops to the first
	// album's cover, the same two-step a series page falls back from a
	// missing still.
	let primaryFailed = $state(false);
	let fallbackFailed = $state(false);
	const artUrl = $derived(
		imageUrl && !primaryFailed
			? imageUrl
			: fallbackImageUrl && !fallbackFailed
				? fallbackImageUrl
				: null
	);
	function onArtError() {
		if (artUrl === imageUrl) primaryFailed = true;
		else fallbackFailed = true;
	}
	const genres = $derived((artist.genres ?? []).filter(Boolean));
	const searchQuery = $derived(encodeURIComponent(artist.name));
	const spotifySearchUrl = $derived(`https://open.spotify.com/search/${searchQuery}`);
	const ytMusicSearchUrl = $derived(`https://music.youtube.com/search?q=${searchQuery}`);

	const stats = $derived(
		[
			// The MusicBrainz entity type (Person / Group) reads as a fact about
			// the artist, not a field to confuse with genre.
			artist.artistType,
			genres.length > 0 ? genres.slice(0, 3).join(', ') : null,
			listedReleases
				? m.music_releasesCount({ count: albumCount })
				: m.music_albumsCount({ count: albumCount }),
			// A catalog page has no songs of its own; only a library artist does.
			artist.added ? m.music_songsCount({ count: songCount }) : null
		].filter(Boolean) as string[]
	);

	// An artist's discography is a group of albums the way a series is a group
	// of seasons - so this reads the same Complete/percent way a series header
	// does, instead of a plain "N in library" fact.
	const albumProgressPercent = $derived(
		albumCount > 0 ? Math.round((inLibraryCount / albumCount) * 100) : null
	);

	/**
	 * Picking an album to add now goes through Discover, not a blanket add -
	 * each provider has its own catalog quirks (Deezer: official releases,
	 * fast covers; MusicBrainz: every edition, slower but complete), so the
	 * choice is the user's rather than always picking one for them. Either
	 * entry is left out when there is nowhere for it to go.
	 */
	const discoverSourceOptions = $derived<DetailAction[]>([
		...(deezerArtistId
			? [
					{
						key: 'discover-deezer',
						icon: Compass,
						label: 'Deezer',
						onSelect: () =>
							goto(resolvePath(`/discover/music/artist/deezer-artist-${deezerArtistId}`))
					}
				]
			: []),
		...(artist.mbid
			? [
					{
						key: 'discover-musicbrainz',
						icon: Compass,
						label: 'MusicBrainz',
						onSelect: () => goto(resolvePath(`/discover/music/artist/${artist.mbid}`))
					}
				]
			: onLinkMusicBrainz
				? [
						{
							key: 'link-musicbrainz',
							icon: Link,
							label: m.music_linkMusicBrainz(),
							onSelect: onLinkMusicBrainz
						}
					]
				: [])
	]);

	/** The page's controls, described once and rendered by the shared bars. */
	const actions = $derived<DetailAction[]>([
		...(readOnly
			? []
			: [
					{
						key: 'monitor',
						icon: artist.monitored ? Eye : EyeOff,
						iconOnly: true,
						active: Boolean(artist.monitored),
						tone: 'success' as const,
						label: artist.monitored
							? m.library_monitorToggle_monitored()
							: m.library_monitorToggle_notMonitored(),
						busy: monitorBusy,
						onSelect: () => onMonitorToggle?.(!artist.monitored)
					}
				]),
		...(onSearchDiscography
			? [
					{
						key: 'search',
						icon: Zap,
						label: searchProgressText ?? m.music_searchDiscography(),
						compactLabel: m.music_searchDiscography(),
						emphasis: 'primary' as const,
						busy: searching,
						disabled: readOnly,
						onSelect: onSearchDiscography
					}
				]
			: []),
		...(discoverSourceOptions.length > 0 && !readOnly
			? [
					{
						key: 'discover',
						icon: Plus,
						label: m.music_browseDiscover(),
						dropdown: discoverSourceOptions
					}
				]
			: []),
		...extraActions
	]);

	const menu = $derived<DetailAction[]>([
		...(onImport
			? [
					{
						key: 'import',
						icon: Download,
						label: m.music_importFromDisk(),
						onSelect: onImport
					}
				]
			: []),
		...(onRefresh
			? [
					{
						key: 'refresh',
						icon: RefreshCw,
						label: refreshing ? m.common_loading() : m.music_refreshMetadata(),
						busy: refreshing,
						onSelect: onRefresh
					}
				]
			: []),
		...(onUnlinkMusicBrainz
			? [
					{
						key: 'unlink-musicbrainz',
						icon: Unlink,
						label: m.music_unlinkMusicBrainz(),
						onSelect: onUnlinkMusicBrainz
					}
				]
			: []),
		...(onEdit ? [{ key: 'edit', icon: Settings, label: m.action_edit(), onSelect: onEdit }] : []),
		...(onRemove
			? [
					{
						key: 'remove',
						icon: Trash2,
						label: m.common_delete(),
						tone: 'error' as const,
						onSelect: onRemove
					}
				]
			: [])
	]);
</script>

<div class="flex flex-col gap-4">
	<DetailActionBar backHref={backHref ?? '/library/music'} {backLabel} {actions} {menu} {onBack} />

	<!-- Hero card -->
	<div class="relative w-full overflow-hidden rounded-xl bg-base-200 shadow-xl">
		<div class="absolute inset-0 h-full w-full">
			{#if artUrl}
				<img
					src={withBase(artUrl)}
					alt=""
					aria-hidden="true"
					class="h-full w-full scale-110 object-cover opacity-55 blur-sm"
					use:imageError={onArtError}
				/>
			{/if}
			<div
				class="absolute inset-0 bg-linear-to-t from-base-200 via-base-200/50 to-transparent"
			></div>
			<div
				class="absolute inset-0 bg-linear-to-r from-base-200 via-base-200/40 to-transparent"
			></div>
		</div>

		<div class="relative z-10">
			<div class="flex flex-col gap-6 p-6 md:flex-row md:p-8">
				<!-- Artist art: square, in the poster slot. -->
				<div class="hidden shrink-0 flex-col gap-2 sm:flex">
					<div class="w-48 overflow-hidden rounded-lg shadow-lg md:w-56">
						{#if artUrl}
							<img
								src={withBase(artUrl)}
								alt={artist.name}
								class="aspect-square h-auto w-full object-cover"
								use:imageError={onArtError}
							/>
						{:else}
							<div class="flex aspect-square w-full items-center justify-center bg-base-300">
								<EighthNotes class="h-12 w-12 text-base-content/25" />
							</div>
						{/if}
					</div>
					<!-- Only a library artist has a monitored state; a catalog page does not. -->
					{#if artist.added && !readOnly}
						<button
							class="flex w-full items-center justify-center gap-1.5 rounded-lg py-1.5 text-xs font-medium transition-colors {artist.monitored
								? 'bg-success/10 text-success hover:bg-success/20'
								: 'bg-base-content/5 text-base-content/40 hover:bg-base-content/10'}"
							disabled={monitorBusy}
							onclick={() => onMonitorToggle?.(!artist.monitored)}
						>
							{#if artist.monitored}
								<Eye size={13} />
								{m.common_monitored()}
							{:else}
								<EyeOff size={13} />
								{m.common_unmonitored()}
							{/if}
						</button>
					{/if}
				</div>

				<!-- Main info -->
				<div class="flex min-w-0 flex-1 flex-col gap-4">
					<div class="min-w-0">
						<h1 class="text-2xl font-bold md:text-3xl">{artist.name}</h1>
						<div
							class="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-base-content/70"
						>
							{#each stats as fact, index (fact)}
								{#if index > 0}<span class="hidden sm:inline">•</span>{/if}
								<span>{fact}</span>
							{/each}
							{#if albumProgressPercent !== null}
								<span>•</span>
								{#if albumProgressPercent === 100}
									<span class="badge badge-sm badge-success">
										{m.library_seasonAccordion_completeBadge()}
									</span>
								{:else if albumProgressPercent > 0}
									<span class="badge badge-sm badge-primary">{albumProgressPercent}%</span>
								{:else}
									<span class="text-base-content/50"
										>{m.music_inLibraryCount({ count: inLibraryCount })}</span
									>
								{/if}
							{/if}
						</div>
					</div>

					{#if similarArtists.length > 0}
						<div>
							<div class="mb-2 text-sm text-base-content/60">{m.music_similarArtists()}</div>
							<div class="flex gap-3 overflow-x-auto pb-1">
								{#each similarArtists.slice(0, 5) as similar (similar.deezerId)}
									<a
										href={resolvePath(`/discover/music/artist/deezer-artist-${similar.deezerId}`)}
										class="flex w-16 shrink-0 flex-col items-center gap-1.5"
									>
										<div class="h-14 w-14 overflow-hidden rounded-full bg-base-300">
											{#if similar.imageUrl}
												<img
													src={similar.imageUrl}
													alt={similar.name}
													class="h-full w-full object-cover"
												/>
											{:else}
												<div
													class="flex h-full w-full items-center justify-center text-lg text-base-content/40"
												>
													{similar.name.charAt(0)}
												</div>
											{/if}
										</div>
										<div class="line-clamp-2 text-center text-xs leading-tight font-medium">
											{similar.name}
										</div>
									</a>
								{/each}
							</div>
						</div>
					{/if}

					<div
						class="flex flex-col gap-2 border-t border-base-content/10 pt-3 sm:flex-row sm:items-center sm:justify-between"
					>
						<div class="flex flex-wrap items-center gap-2">
							<!-- The monitored toggle moved under the artist photo, matching the
							     album hero; "Browse Discover" now rides the "Add missing
							     albums" split button in the bar above instead of its own spot
							     here. -->
							{#if albumProgressPercent !== null}
								<span class="text-sm text-base-content/70">
									{inLibraryCount} / {albumCount}
									{(listedReleases ? m.music_releases() : m.music_tabAlbums()).toLowerCase()}
								</span>
								{#if albumProgressPercent === 100}
									<span class="badge badge-sm badge-success"
										>{m.library_seasonAccordion_completeBadge()}</span
									>
								{:else if albumProgressPercent > 0}
									<span class="badge badge-sm badge-primary">{albumProgressPercent}%</span>
								{/if}
								{#if fileStats?.sizeBytes}
									<span class="badge badge-sm badge-info">{formatBytes(fileStats.sizeBytes)}</span>
								{/if}
							{/if}
							{#if downloadsFor}
								<DownloadingBadge artistId={downloadsFor} />
							{/if}
							{#if libraryHref}
								<a href={resolvePath(libraryHref)} class="btn gap-1 btn-outline btn-primary btn-sm">
									<Check class="h-4 w-4" />
									{m.hero_viewInLibrary()}
								</a>
							{:else if onAddToLibrary}
								<button
									class="btn gap-1 btn-primary btn-sm"
									disabled={addToLibraryBusy}
									onclick={onAddToLibrary}
								>
									<Plus class="h-4 w-4" />
									{m.music_addArtist()}
								</button>
							{/if}
						</div>
						<div
							class="flex w-full items-center gap-1 overflow-x-auto border-t border-base-content/10 pt-2 pb-0.5 sm:w-auto sm:shrink-0 sm:overflow-x-visible sm:border-0 sm:pt-0 sm:pb-0"
						>
							{#if sourceUrl}
								<a
									href={sourceUrl}
									target="_blank"
									rel="noopener noreferrer"
									class="btn shrink-0 gap-1 btn-ghost btn-xs"
								>
									{sourceLabel}<ExternalLink size={12} />
								</a>
							{/if}
							<a
								href={spotifySearchUrl}
								target="_blank"
								rel="noopener noreferrer"
								class="btn shrink-0 gap-1 btn-ghost btn-xs"
							>
								Spotify<ExternalLink size={12} />
							</a>
							<a
								href={ytMusicSearchUrl}
								target="_blank"
								rel="noopener noreferrer"
								class="btn shrink-0 gap-1 btn-ghost btn-xs"
							>
								YouTube Music<ExternalLink size={12} />
							</a>
							{#if deezerUrl}
								<a
									href={deezerUrl}
									target="_blank"
									rel="noopener noreferrer"
									class="btn shrink-0 gap-1 btn-ghost btn-xs"
								>
									Deezer<ExternalLink size={12} />
								</a>
							{/if}
						</div>
					</div>
				</div>

				<!-- Right metadata panel -->
				<div
					class="hidden w-56 shrink-0 rounded-lg bg-base-100/30 p-4 backdrop-blur-sm md:block lg:w-64 lg:p-5"
				>
					<div class="grid grid-cols-2 gap-x-4 gap-y-3">
						{#if artist.added}
							<div class="col-span-2">
								<div class="text-xs text-base-content/50">{m.common_added()}</div>
								<div class="font-medium">{formatDisplayDateShort(artist.added)}</div>
							</div>
						{/if}
						<div>
							<div class="text-xs text-base-content/50">
								{listedReleases ? m.music_releases() : m.music_tabAlbums()}
							</div>
							<div class="font-medium">{albumCount}</div>
						</div>

						{#if artist.added}
							<div>
								<div class="text-xs text-base-content/50">{m.music_tabSongs()}</div>
								<div class="font-medium">{songCount}</div>
							</div>
						{/if}

						{#if fileStats}
							<div>
								<div class="text-xs text-base-content/50">{m.music_tracksPresentLabel()}</div>
								<div class="font-medium">{fileStats.count}</div>
							</div>
							<div>
								<div class="text-xs text-base-content/50">{m.common_size()}</div>
								<div class="font-medium">{formatBytes(fileStats.sizeBytes)}</div>
							</div>
							{#if fileStats.durationSeconds > 0}
								<div>
									<div class="text-xs text-base-content/50">{m.music_totalDurationLabel()}</div>
									<div class="font-medium">{formatDuration(fileStats.durationSeconds * 1000)}</div>
								</div>
							{/if}
						{/if}

						{#if artist.fans}
							<div>
								<div class="text-xs text-base-content/50">{m.music_fansLabel()}</div>
								<div class="font-medium">{artist.fans.toLocaleString()}</div>
							</div>
						{/if}
					</div>
				</div>
			</div>
		</div>
	</div>
</div>

<DetailMobileBar {actions} {menu} />
