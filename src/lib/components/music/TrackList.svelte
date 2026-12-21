<script lang="ts">
	import {
		Ban,
		ChevronDown,
		CircleCheck,
		CircleDashed,
		Clock,
		LoaderCircle,
		Pause,
		Play,
		Radio,
		Search,
		Zap
	} from '@lucide/svelte';
	import * as m from '#lib/paraglide/messages.js';
	import { trackAvailability, type TrackListTrack } from './music-card.js';
	import { SvelteMap } from 'svelte/reactivity';

	type Props = {
		tracks: TrackListTrack[];
		/** Album artist - a per-track credit repeating it is noise, so it is hidden. */
		artistName?: string | null;
		/** False on discovery pages, where "have we got the file" has no meaning. */
		showFileState?: boolean;
		/** Row action: grab the best release for this track's album. */
		onAutoSearch?: (track: TrackListTrack) => void;
		/** Row action: open the interactive search for this track. */
		onOpenSearch?: (track: TrackListTrack) => void;
		/** Track ids with a request in flight. */
		busyTrackIds?: Set<string>;
	};

	let {
		tracks,
		artistName = null,
		showFileState = true,
		onAutoSearch,
		onOpenSearch,
		busyTrackIds = new Set()
	}: Props = $props();

	const discs = $derived.by(() => {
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

	function clock(seconds: number | null | undefined): string {
		if (!seconds) return '–';
		const mins = Math.floor(seconds / 60);
		const secs = seconds % 60;
		return `${mins}:${String(secs).padStart(2, '0')}`;
	}

	// One shared clip, not one <audio> per row: only ever one preview plays at a time.
	let audioEl: HTMLAudioElement | undefined = $state();
	let previewingId = $state<string | null>(null);

	function togglePreview(track: TrackListTrack) {
		if (!track.previewUrl || !audioEl) return;
		if (previewingId === track.id) {
			audioEl.pause();
			previewingId = null;
			return;
		}
		audioEl.src = track.previewUrl;
		void audioEl.play();
		previewingId = track.id;
	}
</script>

<div class="overflow-hidden rounded-xl border border-base-content/10 bg-base-100">
	<div class="flex items-center justify-between gap-3 border-b border-base-content/10 px-4 py-3">
		<p class="text-sm font-medium">
			{m.music_tracksShort({ count: tracks.length })}
			{#if totalRuntime > 0}
				<span class="text-base-content/45"> · {clock(totalRuntime)}</span>
			{/if}
		</p>
		{#if showFileState}
			<p class="flex items-center gap-3 text-xs text-base-content/45">
				<span class="flex items-center gap-1">
					<CircleCheck class="h-3.5 w-3.5 text-success" />{m.common_downloaded()}
				</span>
				{#if tracks.some((track) => trackAvailability(track) === 'streaming')}
					<span class="flex items-center gap-1">
						<Radio class="h-3.5 w-3.5 text-info" />{m.library_fileCard_streaming()}
					</span>
				{/if}
				{#if tracks.some((track) => trackAvailability(track) === 'unavailable')}
					<span class="flex items-center gap-1">
						<Ban class="h-3.5 w-3.5 text-error" />{m.common_unavailable()}
					</span>
				{/if}
				<span class="flex items-center gap-1">
					<CircleDashed class="h-3.5 w-3.5" />{m.common_missing()}
				</span>
			</p>
		{/if}
	</div>

	{#each discs as [disc, discTracks] (disc)}
		{#if multiDisc}
			<div class="flex items-center gap-2 bg-base-200/60 px-4 py-1.5">
				<Clock class="h-3 w-3 text-base-content/40" />
				<span class="text-[11px] font-semibold tracking-wide text-base-content/50 uppercase">
					{m.music_disc({ number: disc })}
				</span>
			</div>
		{/if}
		<table class="table table-sm">
			<thead>
				<tr class="border-none bg-base-200/30 text-[11px] text-base-content/45">
					<th class="w-10 text-right font-medium">#</th>
					<th class="font-medium">{m.common_title()}</th>
					<th class="w-16 text-right font-medium">{m.music_durationLabel()}</th>
					{#if onAutoSearch || onOpenSearch}
						<th class="w-10"></th>
					{/if}
				</tr>
			</thead>
			<tbody>
				{#each discTracks as track (track.id)}
					{@const busy = busyTrackIds.has(track.id)}
					<tr
						class="group border-none hover:bg-base-200/50"
						class:opacity-45={track.monitored === false}
						title={track.monitored === false ? m.music_trackNotMonitored() : undefined}
					>
						<td class="w-10 py-1.5 text-right font-mono text-xs text-base-content/40 tabular-nums">
							{track.trackNumber ?? '–'}
						</td>
						<td class="min-w-0 py-1.5">
							<div class="flex items-center gap-2">
								{#if track.previewUrl}
									<button
										type="button"
										class="btn btn-circle shrink-0 btn-ghost btn-xs"
										onclick={() => togglePreview(track)}
										aria-label={previewingId === track.id
											? m.music_pausePreview()
											: m.music_playPreview()}
									>
										{#if previewingId === track.id}
											<Pause class="h-3.5 w-3.5" />
										{:else}
											<Play class="h-3.5 w-3.5" />
										{/if}
									</button>
								{/if}
								<div class="min-w-0">
									<p class="truncate font-medium">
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
									{#if track.artistCredit && track.artistCredit !== artistName}
										<p class="truncate text-xs text-base-content/50">{track.artistCredit}</p>
									{/if}
								</div>
							</div>
							{#if showFileState}
								{@const availability = trackAvailability(track)}
								<span
									class="mt-1 badge inline-flex items-center gap-1 border-none badge-sm {availability ===
									'downloaded'
										? 'bg-success/15 text-success'
										: availability === 'streaming'
											? 'bg-info/15 text-info'
											: availability === 'unavailable'
												? 'bg-error/15 text-error'
												: 'bg-warning/15 text-warning'}"
								>
									{#if availability === 'downloaded'}
										<CircleCheck class="h-3 w-3" />{m.common_downloaded()}
									{:else if availability === 'streaming'}
										<Radio class="h-3 w-3" />{m.library_fileCard_streaming()}
									{:else if availability === 'unavailable'}
										<Ban class="h-3 w-3" />{m.common_unavailable()}
									{:else}
										<CircleDashed class="h-3 w-3" />{m.common_missing()}
									{/if}
								</span>
							{/if}
						</td>
						<td class="w-16 py-1.5 text-right font-mono text-xs text-base-content/50 tabular-nums">
							{clock(track.duration)}
						</td>
						{#if onAutoSearch || onOpenSearch}
							<td class="w-10">
								<!-- The episode row's search control: auto-grab or pick a release. -->
								<div class="dropdown dropdown-end">
									<div
										tabindex={busy ? -1 : 0}
										role="button"
										class="btn btn-ghost btn-xs"
										class:btn-disabled={busy}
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
							</td>
						{/if}
					</tr>
				{/each}
			</tbody>
		</table>
	{/each}
</div>

<audio bind:this={audioEl} onended={() => (previewingId = null)} class="hidden"></audio>
