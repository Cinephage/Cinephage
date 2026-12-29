<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import { Activity, Clock, ArrowRight } from '@lucide/svelte';
	import Skeleton from '#lib/components/ui/Skeleton.svelte';
	import { resolvePath } from '#lib/utils/routing.js';
	import { formatBytes } from '#lib/utils/format.js';
	import { getMediaLink, canLinkToMedia } from '#lib/utils/media-link.js';
	import {
		statusConfig,
		getCompactStatusLabel,
		formatRelativeTime
	} from '#lib/components/activity/activity-display-utils.js';
	import type { UnifiedActivity } from '#lib/types/activity.js';

	interface Props {
		activities: UnifiedActivity[];
		isLoading: boolean;
	}

	let { activities, isLoading }: Props = $props();

	/** More would leave the cards beside this one far behind; the rest is on the activity page. */
	const ROWS = 10;

	/** The green check says enough about these; every other status is spelled out. */
	const QUIET = new Set(['imported', 'streaming', 'seeding', 'grabbed']);

	const TONES: Record<string, string> = {
		'badge-success': 'text-success',
		'badge-info': 'text-info',
		'badge-warning': 'text-warning',
		'badge-error': 'text-error'
	};
</script>

<section class="rounded-box bg-base-200 px-5 py-4">
	<div class="flex items-center justify-between gap-2">
		<h2 class="flex items-center gap-2 text-lg font-semibold">
			<Activity class="h-5 w-5 shrink-0" />
			{m.dashboard_recentHistory_title()}
		</h2>
		<a href={resolvePath('/activity?tab=history')} class="btn -mr-3 gap-1 btn-ghost btn-sm">
			{m.dashboard_recentHistory_viewAll()}
			<ArrowRight class="h-3.5 w-3.5" />
		</a>
	</div>
	{#if !isLoading && activities.length === 0}
		<div class="py-8 text-center text-base-content/70">
			<Clock class="mx-auto h-8 w-8" />
			<p class="mt-2 text-sm">{m.dashboard_recentHistory_noActivity()}</p>
		</div>
	{:else}
		<table class="mt-2 w-full text-sm">
			<thead class="text-left text-xs text-base-content/70">
				<tr>
					<th class="w-7 py-1.5">
						<span class="sr-only">{m.dashboard_recentHistory_colStatus()}</span>
					</th>
					<th class="py-1.5 font-medium">{m.dashboard_recentHistory_colMedia()}</th>
					<th class="py-1.5 pl-3 text-right font-medium">{m.common_size()}</th>
					<th class="py-1.5 pl-3 text-right font-medium">{m.dashboard_recentHistory_colTime()}</th>
				</tr>
			</thead>
			<tbody class="divide-y divide-base-content/10 border-t border-base-content/10">
				{#if isLoading}
					{#each { length: 6 }, index (index)}
						<tr>
							<td class="py-2.5"><Skeleton variant="circle" class="h-4 w-4" /></td>
							<td class="py-2.5"><Skeleton variant="text" class="w-24" /></td>
							<td class="py-2.5 pl-3"><Skeleton variant="text" class="ml-auto w-10" /></td>
							<td class="py-2.5 pl-3"><Skeleton variant="text" class="ml-auto w-10" /></td>
						</tr>
					{/each}
				{:else}
					{#each activities.slice(0, ROWS) as activity (activity.id)}
						{const config = $derived(statusConfig[activity.status] || statusConfig.no_results)}
						{const tone = $derived(TONES[config.variant] ?? 'text-base-content/70')}
						{const label = $derived(getCompactStatusLabel(activity, config.label))}
						{const spinning = $derived(
							activity.status === 'downloading' || activity.status === 'searching'
						)}
						<tr>
							<td class="py-2" title={label}>
								<config.icon class={['h-4 w-4', tone, { 'animate-spin': spinning }]} />
								{#if QUIET.has(activity.status)}<span class="sr-only">{label}</span>{/if}
							</td>
							<td class="py-2 wrap-anywhere">
								{#if canLinkToMedia(activity)}
									<a href={getMediaLink(activity)} class="font-medium hover:underline">
										{activity.mediaTitle}
									</a>
								{:else}
									<span class="font-medium">{activity.mediaTitle}</span>
								{/if}
								{#if !QUIET.has(activity.status)}
									<span class="block text-xs {tone}">{label}</span>
								{/if}
								{#if activity.status === 'downloading' && activity.downloadProgress !== undefined}
									<progress
										class="progress mt-0.5 h-1 w-24"
										value={activity.downloadProgress}
										max="100"
									></progress>
								{/if}
							</td>
							<td class="py-2 pl-3 text-right whitespace-nowrap text-base-content/70 tabular-nums">
								{activity.size ? formatBytes(activity.size) : '-'}
							</td>
							<td class="py-2 pl-3 text-right whitespace-nowrap text-base-content/70 tabular-nums">
								{formatRelativeTime(activity.startedAt)}
							</td>
						</tr>
					{/each}
				{/if}
			</tbody>
		</table>
	{/if}
</section>
