<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import { ArrowRight } from '@lucide/svelte';
	import { resolve } from '$app/paths';
	import { formatBytes } from '#lib/utils/format.js';
	import type { DashboardStats } from '#lib/types/dashboard.js';

	interface Props {
		stats: DashboardStats;
	}

	let { stats }: Props = $props();

	const rows = $derived([
		{
			label: m.status_downloading(),
			count: Math.max(0, stats.activeDownloads - stats.stalledDownloads)
		},
		{ label: m.status_queued(), count: stats.queuedDownloads },
		{ label: m.status_stalled(), count: stats.stalledDownloads, warn: true },
		...(stats.pausedDownloads > 0
			? [{ label: m.status_paused(), count: stats.pausedDownloads }]
			: []),
		{ label: m.dashboard_downloads_completedToday(), count: stats.completedDownloadsLast24h }
	]);
</script>

<section class="flex flex-col rounded-box bg-base-200 px-5 py-4">
	<div class="flex items-center justify-between gap-2">
		<h2 class="text-lg font-semibold">{m.dashboard_stats_downloads()}</h2>
		<a href={resolve('activity')} class="btn -mr-3 gap-1 btn-ghost btn-sm">
			{m.dashboard_quickActions_viewActivity()}
			<ArrowRight class="h-3.5 w-3.5" />
		</a>
	</div>
	<div class="mt-2 flex items-baseline gap-2">
		<span class="text-3xl leading-none font-bold tabular-nums">{stats.activeDownloads}</span>
		<span class="text-sm text-base-content/70">{m.dashboard_downloads_inProgress()}</span>
		{#if stats.activeDownloads > 0 && stats.downloadSpeedBytes > 0}
			<span class="ml-auto font-medium tabular-nums">
				{formatBytes(stats.downloadSpeedBytes)}/s
			</span>
		{/if}
	</div>
	<progress
		class="progress mt-3 h-1.5"
		value={stats.activeDownloads > 0 ? stats.downloadAvgProgress : 0}
		max="100"
		aria-label={m.dashboard_stats_downloads()}
	></progress>
	<dl class="mt-3 flex flex-1 flex-col justify-around gap-1 text-sm">
		{#each rows as row (row.label)}
			<div class="flex justify-between gap-4">
				<dt class="text-base-content/70">{row.label}</dt>
				<dd
					class={['font-medium tabular-nums', { 'text-warning': 'warn' in row && row.count > 0 }]}
				>
					{row.count}
				</dd>
			</div>
		{/each}
	</dl>
</section>
