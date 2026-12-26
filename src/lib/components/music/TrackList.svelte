<script lang="ts">
	import { fromAction } from 'svelte/attachments';
	import LockedEye from '#lib/components/ui/LockedEye.svelte';
	import LockedEyeOff from '#lib/components/ui/LockedEyeOff.svelte';
	import {
		Ban,
		CheckCircle,
		ChevronDown,
		ChevronRight,
		Clock,
		Disc3,
		Eye,
		EyeOff,
		Info,
		Loader2,
		LoaderCircle,
		Pause,
		Play,
		Search,
		Trash2,
		XCircle,
		Zap
	} from '@lucide/svelte';
	import * as m from '#lib/paraglide/messages.js';
	import { trackAvailability, trackProgress, type TrackListTrack } from './music-card.js';
	import { formatBytes, getFileName } from '#lib/utils/format.js';
	import { withBase } from '#lib/paths.js';
	import { resolvePath } from '#lib/utils/routing.js';
	import { SvelteMap } from 'svelte/reactivity';
	import { viewportDropdown } from '#lib/actions/viewport-dropdown.js';

	type Props = {
		tracks: TrackListTrack[];
		/** Album artist - a per-track credit repeating it is noise, so it is hidden. */
		artistName?: string | null;
		/** False on discovery pages, where "have we got the file" has no meaning. */
		showFileState?: boolean;
		/** The accordion header's group label - "Tracks" unless a caller names it. */
		title?: string;
		/** Collapsed/expanded on first render, the same as a SeasonAccordion row. */
		defaultOpen?: boolean;
		/** True when a parent accordion (AlbumAccordion) already owns the header/
		 *  border/collapse - render just the table, the way a season row embeds
		 *  EpisodeRow directly rather than nesting another boxed accordion. */
		embedded?: boolean;
		/** Header's monitor toggle - the album's own, the same control a season
		 *  row gives its series. Omitted hides the button (read-only contexts). */
		monitored?: boolean | null;
		onMonitorToggle?: (next: boolean) => void;
		monitorBusy?: boolean;
		/** The header toggle shows a warning when only some tracks are monitored. */
		partiallyMonitored?: boolean;
		/** False locks every monitor toggle here. */
		artistMonitored?: boolean | null;
		/** Header's auto-grab action - the album-wide counterpart of a season's
		 *  "auto-grab season pack" lightning bolt. */
		onAutoSearchAlbum?: () => void;
		autoSearchingAlbum?: boolean;
		/** Header's interactive-search action - opens the album-level search. */
		onSearchAlbum?: () => void;
		/** Header's bulk-delete action - the season row's "delete season" trash
		 *  icon, scoped to every track file this group has. */
		onDeleteFiles?: () => void;
		deletingFiles?: boolean;
		/** Row action: whether this one song is wanted - independent of the
		 *  album's own monitor state, the same as an episode's own toggle. */
		onTrackMonitorToggle?: (track: TrackListTrack, next: boolean) => void;
		/** Row action: grab the best release for this track's album. */
		onAutoSearch?: (track: TrackListTrack) => void;
		/** Row action: open the interactive search for this track. */
		onOpenSearch?: (track: TrackListTrack) => void;
		/** Row action: delete this track's own file - the episode row's trash icon. */
		onDeleteFile?: (track: TrackListTrack) => void;
		/** Track ids with a request in flight. */
		busyTrackIds?: Set<string>;
		/** The rows come from many albums (the Songs view): name the artist and
		 *  album on each, and do not group by disc. */
		acrossAlbums?: boolean;
	};

	let {
		tracks,
		artistName = null,
		showFileState = true,
		title = m.music_tracksLabel(),
		defaultOpen = true,
		embedded = false,
		monitored = null,
		onMonitorToggle,
		monitorBusy = false,
		partiallyMonitored = false,
		artistMonitored = null,
		onAutoSearchAlbum,
		autoSearchingAlbum = false,
		onSearchAlbum,
		onDeleteFiles,
		deletingFiles = false,
		onTrackMonitorToggle,
		onAutoSearch,
		onOpenSearch,
		onDeleteFile,
		busyTrackIds = new Set(),
		acrossAlbums = false
	}: Props = $props();

	// Starts collapsed/expanded from the prop, then owns its own state - the
	// same pattern SeasonAccordion uses to avoid re-deriving on every render.
	let isOpen = $state(true);
	$effect(() => {
		isOpen = defaultOpen;
	});

	const hasActionsColumn = $derived(
		acrossAlbums || Boolean(onAutoSearch || onOpenSearch || onDeleteFile || onTrackMonitorToggle)
	);
	// Every track of one album carries the same streamSource - trackProgress
	// needs it to count a streamed album's shortcuts as present, the same way
	// AlbumAccordion's own trackProgress(album) call already does.
	const progress = $derived(
		showFileState ? trackProgress({ tracks, streamSource: tracks[0]?.streamSource ?? null }) : null
	);

	const discs = $derived.by((): [number, TrackListTrack[]][] => {
		// Disc numbers of different albums mean nothing next to each other.
		if (acrossAlbums) return [[1, tracks]];
		const groups = new SvelteMap<number, TrackListTrack[]>();
		for (const track of tracks) {
			const disc = track.discNumber ?? 1;
			groups.set(disc, [...(groups.get(disc) ?? []), track]);
		}
		return [...groups.entries()].sort((a, b) => a[0] - b[0]);
	});

	const multiDisc = $derived(discs.length > 1);
	const totalRuntime = $derived(
		Math.round(tracks.reduce((sum, track) => sum + (track.duration ?? 0), 0))
	);
	// Cumulative file size, the same stat a season header gives its episodes.
	const totalSize = $derived(
		showFileState ? tracks.reduce((sum, track) => sum + (track.file?.sizeBytes ?? 0), 0) : 0
	);
	// An unmonitored album locks every track's own toggle, the same way an
	// unmonitored series locks each of its episodes' - `monitored` is null on
	// pages with no album-level flag to gate by (Discover), which must not lock.
	const isArtistLocked = (track?: TrackListTrack) =>
		artistMonitored === false || track?.artistMonitored === false;
	const isMonitorLocked = (track: TrackListTrack) =>
		isArtistLocked(track) || monitored === false || track.albumMonitored === false;

	/** "2.6" across albums, where there are no disc headings to carry the disc. */
	const numberLabel = (track: TrackListTrack) => {
		if (track.trackNumber === null) return '–';
		return acrossAlbums && (track.discNumber ?? 1) > 1
			? `${track.discNumber}.${track.trackNumber}`
			: String(track.trackNumber);
	};

	function clock(seconds: number | null | undefined): string {
		if (!seconds) return '–';
		// An audio element reports fractional seconds.
		const whole = Math.floor(seconds);
		const mins = Math.floor(whole / 60);
		const secs = whole % 60;
		return `${mins}:${String(secs).padStart(2, '0')}`;
	}

	/** "FLAC · 16-bit · 1411 kbps" - the mobile summary line's single compact string. */
	function qualityLabel(file: NonNullable<TrackListTrack['file']>): string {
		return (
			[
				file.format?.toUpperCase(),
				file.bitDepth ? `${file.bitDepth}-bit` : null,
				file.bitrateKbps ? `${file.bitrateKbps} kbps` : null
			]
				.filter(Boolean)
				.join(' · ') || '–'
		);
	}

	/** Format/bit-depth/bitrate as three separate badges - the same primary/
	 *  secondary/accent slotting QualityBadge gives an episode's resolution/
	 *  source/HDR, so a track's status column reads the same way. */
	function qualityTags(
		file: NonNullable<TrackListTrack['file']>
	): { label: string; variant: 'primary' | 'secondary' | 'accent' }[] {
		const tags: { label: string; variant: 'primary' | 'secondary' | 'accent' }[] = [];
		if (file.format) tags.push({ label: file.format.toUpperCase(), variant: 'primary' });
		if (file.bitDepth) tags.push({ label: `${file.bitDepth}-bit`, variant: 'secondary' });
		if (file.bitrateKbps) tags.push({ label: `${file.bitrateKbps} kbps`, variant: 'accent' });
		return tags;
	}

	/** "44.1 kHz" - trims the trailing zero a plain `/1000` would leave on it. */
	function sampleRateLabel(hz: number): string {
		return `${(hz / 1000).toFixed(1).replace(/\.0$/, '')} kHz`;
	}

	// One shared clip, not one <audio> per row: only ever one track plays at a time.
	let audioEl: HTMLAudioElement | undefined = $state();
	let playingId = $state<string | null>(null);
	let currentTime = $state(0);
	let playingDuration = $state(0);

	/** The library's own file/stream when the track has one to play in full,
	 *  else Deezer's 30s preview clip (the only option on Discover, or a
	 *  library track with no file yet). */
	function trackSrc(track: TrackListTrack): string | null {
		const id = fullTrackId(track);
		return id ? withBase(`/api/streaming/music/track/${id}/stream`) : (track.previewUrl ?? null);
	}

	/** The library track to play in full: this row's own, or a catalog row's match. */
	function fullTrackId(track: TrackListTrack): string | null {
		if (!showFileState) return track.libraryTrackId ?? null;
		const availability = trackAvailability(track);
		return availability === 'downloaded' || availability === 'streaming' ? track.id : null;
	}

	function togglePlay(track: TrackListTrack) {
		const src = trackSrc(track);
		if (!src || !audioEl) return;
		if (playingId === track.id) {
			audioEl.pause();
			playingId = null;
			return;
		}
		audioEl.src = src;
		currentTime = 0;
		playingDuration = track.duration ?? 0;
		playingId = track.id;
		// A failed load must not leave the row showing "playing". The id check
		// ignores the abort of an earlier track's play() when switching rows.
		audioEl.play().catch(() => {
			if (playingId === track.id) playingId = null;
		});
	}

	function seek(track: TrackListTrack, seconds: number) {
		if (!audioEl || playingId !== track.id) return;
		audioEl.currentTime = seconds;
	}
</script>

{#snippet playButton(track: TrackListTrack)}
	{const isFullTrack = $derived(fullTrackId(track) !== null)}
	<button
		type="button"
		class="btn btn-circle shrink-0 btn-ghost btn-xs"
		onclick={() => togglePlay(track)}
		aria-label={playingId === track.id
			? isFullTrack
				? m.music_pause()
				: m.music_pausePreview()
			: isFullTrack
				? m.music_play()
				: m.music_playPreview()}
	>
		{#if playingId === track.id}
			<Pause class="h-3.5 w-3.5" />
		{:else}
			<Play class="h-3.5 w-3.5" />
		{/if}
	</button>
{/snippet}

{#snippet rowActions(track: TrackListTrack, busy: boolean)}
	{const trackMonitorLocked = $derived(isMonitorLocked(track))}
	{#if acrossAlbums}
		<a
			href={resolvePath(`/library/music/${track.albumId}`)}
			class="btn btn-ghost btn-xs"
			title={m.music_goToAlbum()}
			aria-label={m.music_goToAlbum()}
		>
			<Disc3 class="h-3.5 w-3.5" />
		</a>
	{/if}
	{#if onTrackMonitorToggle}
		<button
			class="btn btn-ghost btn-xs disabled:pointer-events-auto disabled:cursor-not-allowed {track.monitored ===
			false
				? 'text-base-content/40'
				: trackMonitorLocked
					? 'text-success/60'
					: 'text-success'}"
			onclick={() => onTrackMonitorToggle(track, track.monitored === false)}
			disabled={trackMonitorLocked}
			title={isArtistLocked(track)
				? m.music_artistUnmonitoredTooltip()
				: trackMonitorLocked
					? m.music_trackRow_albumUnmonitoredTooltip()
					: track.monitored === false
						? m.library_monitorToggle_notMonitored()
						: m.library_monitorToggle_monitored()}
		>
			{#if trackMonitorLocked && track.monitored !== false}
				<LockedEye size={14} />
			{:else if trackMonitorLocked}
				<LockedEyeOff size={14} />
			{:else if track.monitored === false}
				<EyeOff class="h-3.5 w-3.5" />
			{:else}
				<Eye class="h-3.5 w-3.5" />
			{/if}
		</button>
	{/if}
	{#if onAutoSearch || onOpenSearch}
		<!-- The episode row's search control: auto-grab or pick a release. -->
		<div class="dropdown dropdown-end" {@attach fromAction(viewportDropdown)}>
			<div
				tabindex={busy ? -1 : 0}
				role="button"
				class={['btn btn-ghost btn-xs', { 'btn-disabled': busy }]}
				title={m.music_searchTrack()}
				aria-label={m.music_searchTrack()}
				aria-haspopup="menu"
			>
				{#if busy}
					<LoaderCircle class="h-3.5 w-3.5 animate-spin" />
				{:else}
					<Search class="h-3.5 w-3.5" />
				{/if}
				<ChevronDown class="h-2.5 w-2.5" />
			</div>
			<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
			<ul
				tabindex="0"
				class="dropdown-content menu z-50 w-56 rounded-box bg-base-200 p-2 shadow-lg"
			>
				{#if onAutoSearch}
					<li>
						<button disabled={busy} onclick={() => onAutoSearch(track)}>
							<Zap class="h-4 w-4" />
							{m.music_grabBest()}
						</button>
					</li>
				{/if}
				{#if onOpenSearch}
					<li>
						<button onclick={() => onOpenSearch(track)}>
							<Search class="h-4 w-4" />
							{m.music_interactiveSearch()}
						</button>
					</li>
				{/if}
			</ul>
		</div>
	{/if}

	<!-- File info - placeholder until post-import/download audio probing
	     lands; shows whatever format/bitrate fields the file row already has. -->
	{#if track.file}
		<div class="dropdown dropdown-end" {@attach fromAction(viewportDropdown)}>
			<div
				tabindex="0"
				role="button"
				class="btn btn-ghost btn-xs"
				aria-label={m.music_trackInfo_title()}
			>
				<Info class="h-3.5 w-3.5" />
			</div>
			<div
				tabindex="0"
				role="dialog"
				class="dropdown-content z-50 w-64 rounded-lg bg-base-200 p-3 text-xs shadow-xl"
			>
				<div class="space-y-1">
					{#if track.file.format}
						<div>
							{m.music_trackInfo_formatLabel({ format: track.file.format })}
						</div>
					{/if}
					{#if track.file.bitrateKbps}
						<div>
							{m.music_trackInfo_bitrateLabel({
								bitrate: track.file.bitrateKbps
							})}
						</div>
					{/if}
					{#if track.file.bitDepth}
						<div>
							{m.music_trackInfo_bitDepthLabel({ bitDepth: track.file.bitDepth })}
						</div>
					{/if}
					{#if track.file.sampleRateHz}
						<div>
							{m.music_trackInfo_sampleRateLabel({
								sampleRate: sampleRateLabel(track.file.sampleRateHz)
							})}
						</div>
					{/if}
					{#if !track.file.format && !track.file.bitrateKbps && !track.file.bitDepth && !track.file.sampleRateHz}
						<div class="text-base-content/50">
							{m.music_trackInfo_notYetProbed()}
						</div>
					{/if}
				</div>
			</div>
		</div>
	{/if}

	{#if onDeleteFile}
		<button
			class="btn btn-ghost btn-xs {track.file ? 'text-error' : 'text-base-content/30'}"
			disabled={!track.file}
			onclick={() => onDeleteFile(track)}
			title={track.file ? m.common_delete() : m.library_episodeRow_noFilesToDelete()}
		>
			<Trash2 class="h-3.5 w-3.5" />
		</button>
	{/if}
{/snippet}

{#snippet tracksTable()}
	{#each discs as [disc, discTracks] (disc)}
		{#if multiDisc}
			<div class="flex items-center gap-2 bg-base-200/60 px-4 py-1.5">
				<Clock class="h-3 w-3 text-base-content/40" />
				<span class="text-[11px] font-semibold tracking-wide text-base-content/50 uppercase">
					{m.music_disc({ number: disc })}
				</span>
			</div>
		{/if}
		<div class="w-full overflow-x-auto">
			<table class="table w-full table-fixed table-sm sm:min-w-160 sm:table-auto">
				<thead>
					<tr class="text-xs text-base-content/60">
						<th class="w-10 px-1 text-center sm:w-12 sm:px-3">#</th>
						<th>{m.common_title()}</th>
						{#if acrossAlbums}
							<th class="hidden w-48 md:table-cell">{m.music_tabArtist()}</th>
							<th class="hidden w-56 lg:table-cell">{m.music_albumColumn()}</th>
						{/if}
						<th class="hidden w-36 sm:table-cell">{m.music_durationLabel()}</th>
						{#if showFileState}
							<th class="hidden w-32 sm:table-cell">{m.common_status()}</th>
							<th class="hidden w-20 sm:table-cell">{m.common_size()}</th>
						{/if}
						{#if hasActionsColumn}
							<th class="hidden w-28 sm:table-cell">{m.library_seasonAccordion_actionsColumn()}</th>
						{/if}
					</tr>
				</thead>
				<tbody>
					{#each discTracks as track (track.id)}
						{const busy = $derived(busyTrackIds.has(track.id))}
						{const availability = $derived(trackAvailability(track))}
						{const src = $derived(trackSrc(track))}
						<tr class="hover">
							<td class="px-1 text-center font-mono text-xs sm:w-12 sm:px-3 sm:text-sm">
								{numberLabel(track)}
							</td>
							<td class="min-w-0">
								<div class="flex items-center gap-2">
									{#if src}
										<!-- Desktop only: mobile gets this in the compact action row
										     below instead, so it doesn't push the title over. -->
										<div class="hidden shrink-0 sm:block">
											{@render playButton(track)}
										</div>
									{/if}
									<div class="min-w-0 flex-1">
										<p class="font-medium wrap-break-word">
											{track.title}
											{#if track.explicit}
												<span
													class="ml-1 badge badge-ghost align-middle badge-xs"
													title={m.music_explicit()}
												>
													{m.music_explicit()}
												</span>
											{/if}
										</p>
										{#if track.artistCredit && track.artistCredit !== (track.artistName ?? artistName)}
											<p class="truncate text-xs text-base-content/50">{track.artistCredit}</p>
										{/if}
										{#if track.file}
											<p
												class="text-xs wrap-break-word text-base-content/50 {acrossAlbums
													? 'hidden sm:block'
													: ''}"
												title={track.file.relativePath}
											>
												{getFileName(track.file.relativePath)}
											</p>
										{/if}
										{#if acrossAlbums}
											<!-- Narrow screens have no artist/album columns. -->
											<p class="truncate text-xs text-base-content/50 lg:hidden">
												<span class="md:hidden">{track.artistName} · </span>{track.albumTitle}
											</p>
										{/if}
										{#if playingId === track.id}
											<div class="mt-1 flex items-center gap-2">
												<input
													type="range"
													min="0"
													max={playingDuration || 0}
													value={currentTime}
													oninput={(event) => seek(track, Number(event.currentTarget.value))}
													class="range w-full max-w-48 range-primary range-xs"
													aria-label={m.music_seek()}
												/>
												<span
													class="shrink-0 font-mono text-[11px] text-base-content/50 tabular-nums"
												>
													{clock(Math.floor(currentTime))} / {clock(playingDuration)}
												</span>
											</div>
										{/if}
									</div>
								</div>
								{#if showFileState}
									<!-- Mobile: status/duration/size collapse into this one line. -->
									<div
										class="mt-1 flex flex-wrap items-center gap-2 text-xs text-base-content/60 sm:hidden"
									>
										{#if availability === 'downloaded'}
											<span class="inline-flex items-center gap-1 text-success">
												<CheckCircle class="h-3 w-3" />
												{#if track.file}{qualityLabel(
														track.file
													)}{:else}{m.common_downloaded()}{/if}
											</span>
										{:else if availability === 'streaming'}
											<span class="inline-flex items-center gap-1 text-success">
												<CheckCircle class="h-3 w-3" />{m.library_fileCard_streaming()}
											</span>
										{:else if availability === 'unavailable'}
											<span class="inline-flex items-center gap-1 text-error">
												<Ban class="h-3 w-3" />{m.common_unavailable()}
											</span>
										{:else}
											<span class="inline-flex items-center gap-1 text-error">
												<XCircle class="h-3 w-3" />{m.common_missing()}
											</span>
										{/if}
										<span class="text-base-content/40">•</span>
										<span>{clock(track.duration)}</span>
										{#if track.file?.sizeBytes}
											<span class="text-base-content/40">•</span>
											<span>{formatBytes(track.file.sizeBytes)}</span>
										{/if}
									</div>
								{/if}
								{#if src || hasActionsColumn}
									<!-- The actions column is desktop-only; phones get this line. -->
									<div class="mt-1 flex items-center justify-end gap-1 sm:hidden">
										{#if src}
											{@render playButton(track)}
										{/if}
										{#if hasActionsColumn}
											{@render rowActions(track, busy)}
										{/if}
									</div>
								{/if}
							</td>
							{#if acrossAlbums}
								<td class="hidden max-w-48 truncate text-sm md:table-cell">
									<a
										href={resolvePath(`/library/music/artist/${track.artistId}`)}
										class="text-base-content/70 hover:text-primary"
									>
										{track.artistName}
									</a>
								</td>
								<td class="hidden max-w-56 truncate text-sm lg:table-cell">
									<a
										href={resolvePath(`/library/music/${track.albumId}`)}
										class="text-base-content/70 hover:text-primary"
										title={track.albumTitle}
									>
										{track.albumTitle}
									</a>
								</td>
							{/if}
							<td class="hidden text-sm text-base-content/70 tabular-nums sm:table-cell">
								{clock(track.duration)}
							</td>
							{#if showFileState}
								<td class="hidden sm:table-cell">
									{#if availability === 'downloaded'}
										<div class="flex items-center gap-1.5">
											<CheckCircle class="h-4 w-4 shrink-0 text-success" />
											{#if track.file}
												{#each qualityTags(track.file) as tag (tag.label)}
													<span class="badge badge-{tag.variant} badge-sm whitespace-nowrap">
														{tag.label}
													</span>
												{/each}
											{:else}
												<span class="badge badge-ghost badge-sm whitespace-nowrap">
													{m.common_downloaded()}
												</span>
											{/if}
										</div>
									{:else if availability === 'streaming'}
										<div class="flex items-center gap-1.5">
											<CheckCircle class="h-4 w-4 shrink-0 text-success" />
											<span class="badge badge-sm badge-secondary">
												{m.library_fileCard_streaming()}
											</span>
										</div>
									{:else if availability === 'unavailable'}
										<span class="flex items-center gap-1.5 text-error">
											<Ban class="h-4 w-4" />
											<span class="text-sm">{m.common_unavailable()}</span>
										</span>
									{:else}
										<span class="flex items-center gap-1.5 text-error">
											<XCircle class="h-4 w-4" />
											<span class="text-sm">{m.common_missing()}</span>
										</span>
									{/if}
								</td>
							{/if}
							{#if showFileState}
								<td class="hidden text-sm text-base-content/70 sm:table-cell">
									{track.file?.sizeBytes ? formatBytes(track.file.sizeBytes) : '-'}
								</td>
							{/if}
							{#if hasActionsColumn}
								<td class="hidden sm:table-cell">
									<div class="flex flex-wrap items-center gap-1">
										{@render rowActions(track, busy)}
									</div>
								</td>
							{/if}
						</tr>
					{/each}
				</tbody>
			</table>
		</div>
	{/each}
{/snippet}

{#if embedded}
	{@render tracksTable()}
{:else}
	<div class="max-w-full overflow-hidden rounded-lg border border-base-300 bg-base-100">
		<!-- Header - the same accordion row SeasonAccordion gives a season. -->
		<div
			class="flex w-full flex-col gap-3 p-4 transition-colors hover:bg-base-200 sm:flex-row sm:items-center sm:justify-between"
		>
			<button
				type="button"
				class="flex min-w-0 flex-1 items-center gap-3 text-left"
				onclick={() => (isOpen = !isOpen)}
			>
				{#if isOpen}
					<ChevronDown size={20} class="text-base-content/50" />
				{:else}
					<ChevronRight size={20} class="text-base-content/50" />
				{/if}
				<div class="min-w-0">
					<h3 class="font-semibold">{title}</h3>
					<div class="mt-1 flex flex-wrap items-center gap-2 text-sm text-base-content/60">
						<span class="whitespace-nowrap">
							{m.music_tracksShort({ count: tracks.length })}
							{#if totalRuntime > 0}
								<span class="text-base-content/40">·</span>
								{clock(totalRuntime)}
							{/if}
							{#if totalSize > 0}
								<span class="text-base-content/40">·</span>
								{formatBytes(totalSize)}
							{/if}
						</span>
						{#if progress}
							{#if progress.percent === 100}
								<span class="badge badge-xs badge-success">
									{m.library_seasonAccordion_completeBadge()}
								</span>
							{:else if progress.percent >= 0}
								<span class="badge badge-xs badge-primary">{progress.percent}%</span>
							{/if}
						{/if}
					</div>
				</div>
			</button>

			{#if onMonitorToggle || onAutoSearchAlbum || onSearchAlbum || onDeleteFiles}
				<div class="mx-auto flex shrink-0 items-center gap-2 sm:mx-0 sm:ml-auto">
					{#if onMonitorToggle}
						<button
							class="btn btn-ghost btn-sm disabled:pointer-events-auto disabled:cursor-not-allowed {isArtistLocked()
								? monitored
									? partiallyMonitored
										? 'text-warning/60'
										: 'text-success/60'
									: 'text-base-content/40'
								: monitored
									? partiallyMonitored
										? 'text-warning'
										: 'text-success'
									: 'text-base-content/40'}"
							onclick={() => onMonitorToggle(!monitored)}
							disabled={monitorBusy || isArtistLocked()}
							title={isArtistLocked()
								? m.music_artistUnmonitoredTooltip()
								: monitored
									? partiallyMonitored
										? m.library_monitorToggle_partiallyMonitored()
										: m.library_monitorToggle_monitored()
									: m.library_monitorToggle_notMonitored()}
						>
							{#if isArtistLocked() && monitored}
								<LockedEye />
							{:else if isArtistLocked()}
								<LockedEyeOff />
							{:else if monitored}
								<Eye size={16} />
							{:else}
								<EyeOff size={16} />
							{/if}
						</button>
					{/if}
					{#if onAutoSearchAlbum}
						<button
							class="btn btn-ghost btn-sm"
							onclick={onAutoSearchAlbum}
							disabled={autoSearchingAlbum}
							title={m.music_grabBest()}
						>
							{#if autoSearchingAlbum}
								<Loader2 size={16} class="animate-spin" />
							{:else}
								<Zap size={16} />
							{/if}
						</button>
					{/if}
					{#if onSearchAlbum}
						<button
							class="btn btn-ghost btn-sm"
							onclick={onSearchAlbum}
							title={m.music_interactiveSearch()}
						>
							<Search size={16} />
						</button>
					{/if}
					{#if onDeleteFiles}
						<button
							class="btn btn-ghost btn-sm {(progress?.fileTrackCount ?? 0) === 0
								? 'text-base-content/30'
								: 'text-error'}"
							onclick={onDeleteFiles}
							disabled={deletingFiles || (progress?.fileTrackCount ?? 0) === 0}
							title={(progress?.fileTrackCount ?? 0) === 0
								? m.library_seasonAccordion_noFilesToDelete()
								: m.music_deleteTracksTitle()}
						>
							{#if deletingFiles}
								<Loader2 size={16} class="animate-spin" />
							{:else}
								<Trash2 size={16} />
							{/if}
						</button>
					{/if}
				</div>
			{/if}
		</div>

		{#if isOpen}
			<div class="border-t border-base-300">
				{@render tracksTable()}
			</div>
		{/if}
	</div>
{/if}

<audio
	bind:this={audioEl}
	ontimeupdate={() => (currentTime = audioEl?.currentTime ?? 0)}
	onloadedmetadata={() => {
		if (audioEl?.duration) playingDuration = audioEl.duration;
	}}
	onended={() => (playingId = null)}
	onerror={() => (playingId = null)}
	class="hidden"
></audio>
