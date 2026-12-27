<script lang="ts">
	import { fromAction } from 'svelte/attachments';
	import LockedEye from '#lib/components/ui/LockedEye.svelte';
	import LockedEyeOff from '#lib/components/ui/LockedEyeOff.svelte';
	import {
		ChevronDown,
		Eye,
		EyeOff,
		LoaderCircle,
		MoreVertical,
		Search,
		Trash2,
		Info,
		Zap
	} from '@lucide/svelte';
	import AlbumCover from './AlbumCover.svelte';
	import * as m from '#lib/paraglide/messages.js';
	import { resolvePath } from '#lib/utils/routing.js';
	import { isAlbumPartiallyMonitored, trackProgress, type AlbumWithTracks } from './music-card.js';
	import TrackList from './TrackList.svelte';
	import { viewportDropdown } from '#lib/actions/viewport-dropdown.js';

	type Props = {
		/** Albums in display order; each expands to its own tracklist. */
		albums: AlbumWithTracks[];
		openAlbumId: string | null;
		onToggle: (albumId: string) => void;
		/** Row actions: the album is the unit that searches and grabs, like a season. */
		onMonitorToggle?: (album: AlbumWithTracks) => void;
		/** False locks the album and track toggles. */
		artistMonitored?: boolean;
		onAutoSearch?: (album: AlbumWithTracks) => void;
		/** Opens the interactive search for the whole album, not just the best match. */
		onOpenSearch?: (album: AlbumWithTracks) => void;
		onRemove?: (album: AlbumWithTracks) => void;
		/** Albums with a request in flight (search, monitor, delete). */
		busyAlbumIds?: Set<string>;
		/** Per-track action: grab the best release for the track's album. */
		onAutoSearchTrack?: (track: AlbumWithTracks['tracks'][number], album: AlbumWithTracks) => void;
		/** Per-track action: open the interactive search for the track. */
		onOpenSearchTrack?: (track: AlbumWithTracks['tracks'][number], album: AlbumWithTracks) => void;
		/** Per-track action: toggle whether this one song is wanted. */
		onTrackMonitorToggle?: (
			track: AlbumWithTracks['tracks'][number],
			album: AlbumWithTracks,
			next: boolean
		) => void;
		/** Per-track action: delete this one song's own file - the tracklist's trash icon. */
		onDeleteTrack?: (track: AlbumWithTracks['tracks'][number], album: AlbumWithTracks) => void;
	};

	let {
		albums,
		openAlbumId,
		onToggle,
		onMonitorToggle,
		artistMonitored = true,
		onAutoSearch,
		onOpenSearch,
		onRemove,
		busyAlbumIds = new Set(),
		onAutoSearchTrack,
		onOpenSearchTrack,
		onTrackMonitorToggle,
		onDeleteTrack
	}: Props = $props();
</script>

<ul class="space-y-2">
	{#each albums as album (album.id)}
		{const open = $derived(openAlbumId === album.id)}
		{const busy = $derived(busyAlbumIds.has(album.id))}
		{const progress = $derived(trackProgress(album))}
		{const partiallyMonitored = $derived(isAlbumPartiallyMonitored(album))}
		<li class="overflow-hidden rounded-xl border border-base-content/10 bg-base-100">
			<div class="flex items-center gap-2 p-3">
				<button
					class="flex min-w-0 flex-1 items-center gap-3 text-left"
					onclick={() => onToggle(album.id)}
					aria-expanded={open}
				>
					<div class="h-12 w-12 shrink-0 overflow-hidden rounded bg-base-300">
						<AlbumCover
							albumId={album.id}
							hasCover={album.hasCover}
							alt={album.title}
							placeholderTextClass="text-[0.5rem]"
						/>
					</div>

					<div class="min-w-0 flex-1">
						<p class="truncate font-medium">{album.title}</p>
						<p class="truncate text-xs text-base-content/50">
							{[album.year, album.primaryType, m.music_tracksShort({ count: album.tracks.length })]
								.filter(Boolean)
								.join(' · ')}
						</p>
					</div>

					<!-- An album is a group of tracks, the way a season is a group of
					     episodes - so this reads the same Complete/percent/Missing way
					     a season row does, instead of one binary file badge. -->
					<div class="hidden shrink-0 items-center gap-2 sm:flex">
						{#if progress}
							{#if progress.percent === 100}
								<span class="badge badge-sm badge-success">
									{m.library_seasonAccordion_completeBadge()}
								</span>
							{:else if progress.percent >= 0}
								<span class="badge badge-sm badge-primary">{progress.percent}%</span>
							{/if}
						{/if}
					</div>

					<ChevronDown
						class="h-4 w-4 shrink-0 text-base-content/40 transition-transform {open
							? 'rotate-180'
							: ''}"
					/>
				</button>

				<!-- Row actions: monitor, search, more - the season row's set. -->
				{#if onMonitorToggle}
					<button
						class="btn btn-ghost btn-xs disabled:pointer-events-auto disabled:cursor-not-allowed {!artistMonitored
							? album.monitored
								? partiallyMonitored
									? 'text-warning/60'
									: 'text-success/60'
								: 'text-base-content/40'
							: album.monitored
								? partiallyMonitored
									? 'text-warning'
									: 'text-success'
								: 'text-base-content/40'}"
						title={!artistMonitored
							? m.music_artistUnmonitoredTooltip()
							: album.monitored
								? partiallyMonitored
									? m.library_monitorToggle_partiallyMonitored()
									: m.common_monitored()
								: m.common_unmonitored()}
						disabled={busy || !artistMonitored}
						onclick={() => onMonitorToggle(album)}
					>
						{#if !artistMonitored && album.monitored}
							<LockedEye />
						{:else if !artistMonitored}
							<LockedEyeOff />
						{:else if album.monitored}
							<Eye class="h-4 w-4" />
						{:else}
							<EyeOff class="h-4 w-4" />
						{/if}
					</button>
				{/if}

				{#if onAutoSearch}
					<button
						class="btn btn-ghost btn-xs"
						title={m.music_findReleases()}
						disabled={busy}
						onclick={() => onAutoSearch(album)}
					>
						{#if busy}
							<LoaderCircle class="h-4 w-4 animate-spin" />
						{:else}
							<Zap class="h-4 w-4" />
						{/if}
					</button>
				{/if}

				{#if onOpenSearch}
					<button
						class="btn btn-ghost btn-xs"
						title={m.music_interactiveSearch()}
						onclick={() => onOpenSearch(album)}
					>
						<Search class="h-4 w-4" />
					</button>
				{/if}

				{#if onRemove || album.id}
					<div class="dropdown dropdown-end" {@attach fromAction(viewportDropdown)}>
						<div tabindex="0" role="button" class="btn btn-ghost btn-xs">
							<MoreVertical class="h-4 w-4" />
						</div>
						<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
						<ul
							tabindex="0"
							class="dropdown-content menu z-50 w-44 rounded-box border border-base-content/10 bg-base-200 p-2 shadow-lg"
						>
							<li>
								<a href={resolvePath(`/library/music/${album.id}`)}>
									<Info class="h-4 w-4" />
									{m.common_details()}
								</a>
							</li>
							{#if onRemove}
								<li>
									<button class="text-error" onclick={() => onRemove(album)}>
										<Trash2 class="h-4 w-4" />
										{m.music_removeAlbum()}
									</button>
								</li>
							{/if}
						</ul>
					</div>
				{/if}
			</div>

			{#if open}
				<div class="border-t border-base-content/10">
					{#if album.tracks.length === 0}
						<p class="px-2 py-6 text-center text-sm text-base-content/50">{m.music_noTracks()}</p>
					{:else}
						<TrackList
							tracks={album.tracks}
							artistName={album.artistName}
							embedded
							monitored={album.monitored}
							{artistMonitored}
							onAutoSearch={onAutoSearchTrack
								? (track) => onAutoSearchTrack(track, album)
								: undefined}
							onOpenSearch={onOpenSearchTrack
								? (track) => onOpenSearchTrack(track, album)
								: undefined}
							onTrackMonitorToggle={onTrackMonitorToggle
								? (track, next) => onTrackMonitorToggle(track, album, next)
								: undefined}
							onDeleteFile={onDeleteTrack ? (track) => onDeleteTrack(track, album) : undefined}
						/>
					{/if}
				</div>
			{/if}
		</li>
	{/each}
</ul>
