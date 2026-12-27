<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import type { StorageSummary } from './utils.js';
	import { formatBytes } from '#lib/utils/format.js';

	interface Props {
		storage: StorageSummary;
	}

	let { storage }: Props = $props();

	const movieRatio = $derived(
		storage.totalUsedBytes > 0 ? (storage.moviesUsedBytes / storage.totalUsedBytes) * 100 : 0
	);
	const tvRatio = $derived(
		storage.totalUsedBytes > 0 ? (storage.tvUsedBytes / storage.totalUsedBytes) * 100 : 0
	);
	const subtitleRatio = $derived(
		storage.totalUsedBytes > 0 ? (storage.subtitlesUsedBytes / storage.totalUsedBytes) * 100 : 0
	);
</script>

<div class="card bg-base-200 p-5">
	<div class="flex flex-col gap-5 sm:flex-row sm:items-start sm:gap-8">
		<div class="shrink-0">
			<div class="text-4xl font-bold tracking-tight">{formatBytes(storage.totalUsedBytes)}</div>
			<div class="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-sm text-base-content/60">
				<span>{storage.movieCount} {m.smartlists_preview_movies()}</span>
				<span class="text-base-content/30">&middot;</span>
				<span>{m.storage_seriesCount({ count: storage.seriesCount })}</span>
				<span class="text-base-content/30">&middot;</span>
				<span>{m.storage_subtitlesCount({ count: storage.subtitleCount })}</span>
			</div>
		</div>
		<div class="min-w-0 flex-1">
			{#if storage.totalUsedBytes > 0}
				<div class="flex h-3 overflow-hidden rounded-full bg-base-300/60">
					<div
						class="h-full bg-primary transition-all"
						style="width: {movieRatio}%"
						title={m.storage_labelSizePercent({
							label: m.common_movies(),
							size: formatBytes(storage.moviesUsedBytes),
							percent: Math.round(movieRatio)
						})}
					></div>
					<div
						class="h-full bg-secondary transition-all"
						style="width: {tvRatio}%"
						title={m.storage_labelSizePercent({
							label: m.blockedMedia_mediaTypeTV(),
							size: formatBytes(storage.tvUsedBytes),
							percent: Math.round(tvRatio)
						})}
					></div>
					<div
						class="h-full bg-accent transition-all"
						style="width: {subtitleRatio}%"
						title={m.storage_labelSizePercent({
							label: m.bugreport_area_subtitles(),
							size: formatBytes(storage.subtitlesUsedBytes),
							percent: Math.round(subtitleRatio)
						})}
					></div>
				</div>
			{/if}
			<div class="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-base-content/60">
				<span class="inline-flex items-center gap-1.5">
					<span class="inline-block h-2.5 w-2.5 rounded-full bg-primary"></span>
					{m.storage_labelSizePercent({
						label: m.common_movies(),
						size: formatBytes(storage.moviesUsedBytes),
						percent: Math.round(movieRatio)
					})}
				</span>
				<span class="inline-flex items-center gap-1.5">
					<span class="inline-block h-2.5 w-2.5 rounded-full bg-secondary"></span>
					{m.storage_labelSizePercent({
						label: m.blockedMedia_mediaTypeTV(),
						size: formatBytes(storage.tvUsedBytes),
						percent: Math.round(tvRatio)
					})}
				</span>
				<span class="inline-flex items-center gap-1.5">
					<span class="inline-block h-2.5 w-2.5 rounded-full bg-accent"></span>
					{m.storage_labelSizePercent({
						label: m.bugreport_area_subtitles(),
						size: formatBytes(storage.subtitlesUsedBytes),
						percent: Math.round(subtitleRatio)
					})}
				</span>
			</div>
		</div>
	</div>
</div>
