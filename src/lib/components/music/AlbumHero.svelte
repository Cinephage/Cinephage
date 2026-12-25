<script lang="ts">
	import LockedEye from '#lib/components/ui/LockedEye.svelte';
	import LockedEyeOff from '#lib/components/ui/LockedEyeOff.svelte';
	import { withBase } from '#lib/paths.js';
	import {
		Check,
		Download,
		ExternalLink,
		Eye,
		EyeOff,
		Plus,
		RefreshCw,
		Replace,
		Search,
		Settings,
		Trash2,
		Zap
	} from '@lucide/svelte';
	import * as m from '#lib/paraglide/messages.js';
	import DownloadingBadge from './DownloadingBadge.svelte';
	import { resolvePath } from '#lib/utils/routing.js';
	import { imageError } from '#lib/actions/image-error.js';
	import { formatBytes, formatDisplayDateShort } from '#lib/utils/format.js';
	import DetailActionBar from '#lib/components/library/DetailActionBar.svelte';
	import DetailMobileBar from '#lib/components/library/DetailMobileBar.svelte';
	import type { DetailAction } from '#lib/components/library/detail-actions.js';
	import AlbumCoverPlaceholder from './AlbumCoverPlaceholder.svelte';
	import { formatRuntime, trackProgress } from './music-card.js';
	import type { AlbumHeroAlbum } from './music-card.js';

	type Props = {
		album: AlbumHeroAlbum;
		coverUrl?: string | null;
		/** Where the artist name links. Library albums point at the library artist page. */
		artistHref?: string | null;
		backHref?: string | null;
		backLabel?: string | null;
		/** Real browser back instead of always landing on backHref - see DetailActionBar. */
		onBack?: (event: MouseEvent) => void;
		/** Collaborators parsed from track credits - the cast row's music form. */
		featured?: string[];
		/** Deezer's own credited role per featured name, keyed by that same name. */
		featuredRoles?: Record<string, string>;
		/** Hides the monitor toggle and every mutating control. */
		readOnly?: boolean;
		onMonitorToggle?: (next: boolean) => void;
		monitorBusy?: boolean;
		onAutoSearch?: () => void;
		autoSearching?: boolean;
		onFindReleases?: () => void;
		findBusy?: boolean;
		onImport?: (() => void) | null;
		onEdit?: (() => void) | null;
		onRemove?: (() => void) | null;
		onRefresh?: (() => void) | null;
		refreshing?: boolean;
		onChangeMatch?: (() => void) | null;
		/** Page-level controls that ride in the same bars (Discover's add button). */
		extraActions?: DetailAction[];
		/** Set on a discover page when the album is already in the library - a
		 *  "View in Library" pill next to status, the same pairing movie/TV use. */
		libraryHref?: string | null;
		/** Set on a discover page when the album is not in the library and the
		 *  viewer can add it - an "Add to Library" button next to status. */
		onAddToLibrary?: (() => void) | null;
		addToLibraryBusy?: boolean;
		/** The library album whose downloads the header reports. Unset on Discover. */
		downloadsFor?: string | null;
	};

	let {
		album,
		coverUrl = null,
		artistHref = null,
		backHref = null,
		backLabel = m.nav_music(),
		onBack,
		readOnly = false,
		onMonitorToggle,
		monitorBusy = false,
		onAutoSearch,
		autoSearching = false,
		onFindReleases,
		findBusy = false,
		onImport = null,
		onEdit = null,
		onRemove = null,
		onRefresh = null,
		refreshing = false,
		onChangeMatch = null,
		extraActions = [],
		libraryHref = null,
		onAddToLibrary = null,
		addToLibraryBusy = false,
		downloadsFor = null
	}: Props = $props();

	const runtime = $derived(formatRuntime(album.duration));
	// Covers are a remote URL on the discover pages and a proxy on library ones;
	// either can 404 (release groups without art are common), so the hero owns
	// the fallback instead of every caller repeating a probe image.
	let coverFailed = $state(false);
	const artUrl = $derived(coverUrl && !coverFailed ? coverUrl : null);
	// An album is a group of tracks, the way a season is a group of episodes -
	// so its hero reads the same Complete/percent way a series header does.
	// Null `hasFile` means "not in the library" (a Discover tile), which has
	// no file state to report at all - not the same as 0%.
	const progress = $derived(
		album.hasFile !== null && album.hasFile !== undefined ? trackProgress(album) : null
	);
	const stats = $derived(
		[
			album.trackCount ? m.music_tracksShort({ count: album.trackCount }) : null,
			runtime,
			album.mediaCount && album.mediaCount > 1
				? m.music_discsShort({ count: album.mediaCount })
				: null,
			album.primaryType,
			album.genres?.length ? album.genres.slice(0, 3).join(', ') : null
		].filter(Boolean) as string[]
	);
	const sourceUrl = $derived(
		album.mbid ? `https://musicbrainz.org/release-group/${album.mbid}` : null
	);
	const deezerUrl = $derived(
		album.deezerAlbumId ? `https://www.deezer.com/album/${album.deezerAlbumId}` : null
	);
	// Neither service is integrated (no stored Spotify/YouTube Music ids), so
	// these open a search instead of the exact album - the closest honest link
	// without inventing data we don't have.
	const searchQuery = $derived(encodeURIComponent(`${album.artistName} ${album.title}`));
	const spotifySearchUrl = $derived(`https://open.spotify.com/search/${searchQuery}`);
	const ytMusicSearchUrl = $derived(`https://music.youtube.com/search?q=${searchQuery}`);

	/** The page's controls, described once and rendered by the shared bars. */
	const actions = $derived<DetailAction[]>([
		...(readOnly
			? []
			: [
					{
						key: 'monitor',
						icon:
							album.artistMonitored === false
								? album.monitored
									? LockedEye
									: LockedEyeOff
								: album.monitored
									? Eye
									: EyeOff,
						iconOnly: true,
						active: Boolean(album.monitored),
						tone: 'success' as const,
						label:
							album.artistMonitored === false
								? m.music_artistUnmonitoredTooltip()
								: album.monitored
									? m.library_monitorToggle_monitored()
									: m.library_monitorToggle_notMonitored(),
						// The full reason does not fit under a mobile bar icon
						compactLabel: album.artistMonitored === false ? m.common_locked() : undefined,
						disabled: album.artistMonitored === false,
						busy: monitorBusy,
						onSelect: () => onMonitorToggle?.(!album.monitored)
					}
				]),
		...(onAutoSearch
			? [
					{
						key: 'auto-grab',
						icon: Zap,
						label: m.music_autoGrab(),
						emphasis: 'primary' as const,
						busy: autoSearching,
						disabled: readOnly,
						onSelect: onAutoSearch
					}
				]
			: []),
		...(onFindReleases
			? [
					{
						key: 'find',
						icon: Search,
						label: m.music_findReleases(),
						busy: findBusy,
						disabled: readOnly,
						onSelect: onFindReleases
					}
				]
			: []),
		...(onImport
			? [
					{
						key: 'import',
						icon: Download,
						label: m.music_importFromDisk(),
						disabled: readOnly,
						onSelect: onImport
					}
				]
			: []),
		...extraActions
	]);

	const menu = $derived<DetailAction[]>([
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
		...(onChangeMatch
			? [
					{
						key: 'change-match',
						icon: Replace,
						label: m.library_changeMatch_menuLabel(),
						onSelect: onChangeMatch
					}
				]
			: []),
		...(onEdit ? [{ key: 'edit', icon: Settings, label: m.action_edit(), onSelect: onEdit }] : []),
		...(onRemove
			? [
					{
						key: 'remove',
						icon: Trash2,
						label: m.action_delete(),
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
		<!-- Backdrop: the cover, at the same weight the movie page gives a still. -->
		<div class="absolute inset-0 h-full w-full">
			{#if artUrl}
				<img
					src={withBase(artUrl)}
					alt=""
					aria-hidden="true"
					class="h-full w-full scale-110 object-cover opacity-55"
					use:imageError={() => (coverFailed = true)}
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
				<!-- Cover -->
				<div class="hidden shrink-0 flex-col gap-2 sm:flex">
					<div class="w-48 overflow-hidden rounded-lg shadow-lg md:w-56">
						{#if artUrl}
							<img
								src={withBase(artUrl)}
								alt={album.title}
								class="aspect-square h-auto w-full object-cover"
								use:imageError={() => (coverFailed = true)}
							/>
						{:else}
							<div class="aspect-square w-full">
								<AlbumCoverPlaceholder title={album.title} textClass="text-lg" />
							</div>
						{/if}
					</div>
					{#if !readOnly}
						<span
							class="flex w-full items-center justify-center gap-1.5 rounded-lg py-1.5 text-xs font-medium {album.monitored
								? 'bg-success/10 text-success'
								: 'bg-base-content/5 text-base-content/40'}"
							title={album.artistMonitored === false
								? m.music_artistUnmonitoredTooltip()
								: undefined}
						>
							{#if album.artistMonitored === false}
								{#if album.monitored}
									<LockedEye size={13} />
								{:else}
									<LockedEyeOff size={13} />
								{/if}
								{album.monitored ? m.common_monitored() : m.common_unmonitored()}
							{:else if album.monitored}
								<Eye size={13} />
								{m.common_monitored()}
							{:else}
								<EyeOff size={13} />
								{m.common_unmonitored()}
							{/if}
						</span>
					{/if}
				</div>

				<!-- Main info -->
				<div class="flex min-w-0 flex-1 flex-col gap-4">
					<div class="min-w-0">
						<h1 class="text-2xl font-bold md:text-3xl">
							{album.title}
							{#if album.year}
								<span class="font-normal text-base-content/60">({album.year})</span>
							{/if}
						</h1>
						<div
							class="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-base-content/70"
						>
							{#each stats as fact, index (fact)}
								{#if index > 0}<span class="hidden sm:inline">•</span>{/if}
								<span>{fact}</span>
							{/each}
						</div>
					</div>

					<div class="flex flex-wrap items-baseline gap-x-2">
						<span class="text-xs font-medium tracking-wide text-base-content/45 uppercase">
							{m.music_tabArtist()}
						</span>
						{#if artistHref}
							<a
								class="w-fit text-lg font-medium text-base-content/75 underline-offset-4 transition-colors hover:text-primary hover:underline"
								href={resolvePath(artistHref)}
							>
								{album.artistName}
							</a>
						{:else}
							<p class="text-lg font-medium text-base-content/75">{album.artistName}</p>
						{/if}
					</div>

					{#if (album.similarArtists?.length ?? 0) > 0}
						<div>
							<div class="mb-2 text-sm text-base-content/60">{m.music_similarArtists()}</div>
							<div class="flex gap-3 overflow-x-auto pb-1">
								{#each (album.similarArtists ?? []).slice(0, 5) as similar (similar.deezerId)}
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

					<!-- Status badges and external links: the movie hero's footer row. -->
					<div
						class="flex flex-col gap-2 border-t border-base-content/10 pt-3 sm:flex-row sm:items-center sm:justify-between"
					>
						<div class="flex flex-wrap items-center gap-2">
							{#if progress}
								<span class="text-sm text-base-content/70">
									{progress.fileTrackCount} / {progress.trackCount}
									{m.music_tracksLabel().toLowerCase()}
								</span>
								{#if progress.percent === 100}
									<span class="badge badge-sm badge-success">
										{m.library_seasonAccordion_completeBadge()}
									</span>
								{:else if progress.percent > 0}
									<span class="badge badge-sm badge-primary">{progress.percent}%</span>
								{/if}
								{#if album.sizeBytes}
									<span class="badge badge-sm badge-info">{formatBytes(album.sizeBytes)}</span>
								{/if}
							{:else if album.hasFile && album.trackCount}
								<span class="badge badge-outline badge-sm">
									{m.music_tracksShort({ count: album.trackCount })}
								</span>
							{/if}
							{#if downloadsFor}
								<DownloadingBadge albumId={downloadsFor} />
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
									{m.hero_addToLibrary()}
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
									MusicBrainz<ExternalLink size={12} />
								</a>
							{/if}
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
						</div>
					</div>
				</div>

				<!-- Right metadata panel: the movie hero's, with edition facts. -->
				<div
					class="hidden w-56 shrink-0 rounded-lg bg-base-100/30 p-4 backdrop-blur-sm md:block lg:w-64 lg:p-5"
				>
					<div class="grid grid-cols-2 gap-x-4 gap-y-3">
						{#if album.trackCount}
							<div>
								<div class="text-xs text-base-content/50">{m.music_tracksLabel()}</div>
								<div class="font-medium">{album.trackCount}</div>
							</div>
						{/if}
						{#if runtime}
							<div>
								<div class="text-xs text-base-content/50">{m.music_durationLabel()}</div>
								<div class="font-medium">{runtime}</div>
							</div>
						{/if}
						{#if album.firstReleaseDate}
							<div>
								<div class="text-xs text-base-content/50">{m.music_releaseDateLabel()}</div>
								<div class="font-medium">{formatDisplayDateShort(album.firstReleaseDate)}</div>
							</div>
						{/if}
						{#if album.fans}
							<div>
								<div class="text-xs text-base-content/50">{m.music_fansLabel()}</div>
								<div class="font-medium">{album.fans.toLocaleString()}</div>
							</div>
						{/if}
						{#if album.labelName}
							<div class="col-span-2">
								<div class="text-xs text-base-content/50">{m.music_labelLabel()}</div>
								<div class="font-medium">{album.labelName}</div>
							</div>
						{/if}
						{#if album.catalogNumber}
							<div>
								<div class="text-xs text-base-content/50">{m.music_catalogNumber()}</div>
								<div class="font-mono text-xs">{album.catalogNumber}</div>
							</div>
						{/if}
						{#if album.barcode}
							<div>
								<div class="text-xs text-base-content/50">{m.music_barcode()}</div>
								<div class="font-mono text-xs">{album.barcode}</div>
							</div>
						{/if}
						{#if album.country}
							<div>
								<div class="text-xs text-base-content/50">{m.music_country()}</div>
								<div class="font-medium">{album.country}</div>
							</div>
						{/if}
						{#if album.mediaCount && album.mediaCount > 1}
							<div>
								<div class="text-xs text-base-content/50">{m.music_discsLabel()}</div>
								<div class="font-medium">{album.mediaCount}</div>
							</div>
						{/if}
					</div>
				</div>
			</div>
		</div>
	</div>
</div>

<DetailMobileBar {actions} {menu} />
