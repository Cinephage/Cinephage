<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import { CalendarX2, CheckCircle2, CircleX, FileQuestion, FolderX } from '@lucide/svelte';
	import { refreshAll } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { retryQueueItem } from '#lib/api/downloads.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import type { DashboardStats } from '#lib/types/dashboard.js';

	interface Props {
		stats: DashboardStats;
	}

	let { stats }: Props = $props();

	let retrying = $state(false);

	const missingEpisodes = $derived(stats.episodes.missing);
	const total = $derived(
		(stats.failedDownloads.count > 0 ? 1 : 0) +
			(missingEpisodes > 0 ? 1 : 0) +
			(stats.unmatchedFiles > 0 ? 1 : 0) +
			(stats.missingRootFolders > 0 ? 1 : 0)
	);

	async function retryFailed() {
		if (retrying) return;
		retrying = true;
		let failed = 0;
		// One at a time: each retry talks to the download client.
		for (const { id } of stats.failedDownloads.items) {
			try {
				await retryQueueItem(id);
			} catch {
				failed++;
			}
		}
		if (failed > 0) toasts.error(m.toast_activity_failedToRetry());
		else toasts.success(m.requests_retried());
		await refreshAll();
		retrying = false;
	}
</script>

{#snippet row(Icon: typeof CircleX, tone: string, label: string, count: number, detail: string)}
	<Icon class="h-5 w-5 shrink-0 {tone}" />
	<div class="min-w-0 grow basis-44">
		<p class="font-medium">
			{label}
			<span class="ml-1 text-base-content/70 tabular-nums">{count}</span>
		</p>
		<p class="line-clamp-2 text-sm wrap-anywhere text-base-content/70">{detail}</p>
	</div>
{/snippet}

<section class="flex flex-col rounded-box bg-base-200 px-5 pt-4 pb-2">
	<h2 class="text-lg font-semibold">{m.activity_importJobsCardNeedsAttention()}</h2>
	{#if total === 0}
		<div class="flex flex-1 items-center gap-3 py-4 text-base-content/70">
			<CheckCircle2 class="h-5 w-5 shrink-0 text-success" />
			<p>{m.dashboard_attention_empty()}</p>
		</div>
	{:else}
		<ul class="divide-y divide-base-content/10">
			{#if stats.failedDownloads.count > 0}
				<li class="flex flex-wrap items-center gap-x-3 gap-y-2 py-2.5">
					{@render row(
						CircleX,
						'text-error',
						m.dashboard_attention_failedDownloads(),
						stats.failedDownloads.count,
						stats.failedDownloads.items
							.slice(0, 3)
							.map((item) => item.title)
							.join(', ')
					)}
					<button
						type="button"
						class="btn ml-auto btn-sm"
						disabled={retrying}
						onclick={retryFailed}
					>
						{#if retrying}<span class="loading loading-xs loading-spinner"></span>{/if}
						{m.common_retry()}
					</button>
				</li>
			{/if}
			{#if missingEpisodes > 0}
				<li class="flex flex-wrap items-center gap-x-3 gap-y-2 py-2.5">
					{@render row(
						CalendarX2,
						'text-warning',
						m.dashboard_stats_missingEpisodes(),
						missingEpisodes,
						m.dashboard_stats_airedNotDownloaded()
					)}
					<a href={resolve('settings/monitoring/tasks')} class="btn ml-auto btn-sm">
						{m.dashboard_quickActions_searchMissing()}
					</a>
				</li>
			{/if}
			{#if stats.unmatchedFiles > 0}
				<li class="flex flex-wrap items-center gap-x-3 gap-y-2 py-2.5">
					{@render row(
						FileQuestion,
						'text-warning',
						m.nav_unmatchedFiles(),
						stats.unmatchedFiles,
						m.dashboard_stats_filesNeedAttention()
					)}
					<a href={resolve('library/unmatched')} class="btn ml-auto btn-sm">
						{m.dashboard_attention_match()}
					</a>
				</li>
			{/if}
			{#if stats.missingRootFolders > 0}
				<li class="flex flex-wrap items-center gap-x-3 gap-y-2 py-2.5">
					{@render row(
						FolderX,
						'text-warning',
						m.dashboard_stats_rootFolderIssues(),
						stats.missingRootFolders,
						m.dashboard_attention_noRootFolder()
					)}
					<a href={resolve('library/unmatched')} class="btn ml-auto btn-sm">{m.action_view()}</a>
				</li>
			{/if}
		</ul>
	{/if}
</section>
