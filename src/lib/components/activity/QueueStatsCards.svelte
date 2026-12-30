<script lang="ts">
	import StatTile from '#lib/components/ui/StatTile.svelte';
	import * as m from '#lib/paraglide/messages.js';
	import type {
		QueueCardStats,
		QueueCardStatusFilter
	} from '../../../routes/activity/activity-constants.js';

	interface Props {
		stats: QueueCardStats;
		activeFilter: QueueCardStatusFilter;
		onFilterSelect: (status: QueueCardStatusFilter) => void;
		unmatchedCount?: number | null;
		unmatchedActive?: boolean;
		onUnmatchedSelect?: () => void;
	}

	let {
		stats,
		activeFilter,
		onFilterSelect,
		unmatchedCount,
		unmatchedActive = false,
		onUnmatchedSelect
	}: Props = $props();

	const tiles = $derived<
		{ status: QueueCardStatusFilter; label: string; count: number; tone: string }[]
	>([
		{ status: 'all', label: m.activity_queueStats_total(), count: stats.totalCount, tone: '' },
		{
			status: 'downloading',
			label: m.status_downloading(),
			count: stats.downloadingCount,
			tone: 'text-info'
		},
		{ status: 'seeding', label: m.status_seeding(), count: stats.seedingCount, tone: '' },
		{ status: 'paused', label: m.status_paused(), count: stats.pausedCount, tone: 'text-warning' },
		{ status: 'failed', label: m.status_failed(), count: stats.failedCount, tone: 'text-error' }
	]);
</script>

<div class="grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-6">
	{#each tiles as { status, ...tile } (status)}
		<!-- Status filters don't apply on the unmatched tab (different data
		     source) - only the Unmatched tile highlights there. -->
		<StatTile
			{...tile}
			active={!unmatchedActive && activeFilter === status}
			onclick={() => onFilterSelect(status)}
		/>
	{/each}
	<StatTile
		label={m.activity_queueStats_unmatched()}
		count={unmatchedCount ?? null}
		active={unmatchedActive}
		onclick={() => onUnmatchedSelect?.()}
	/>
</div>
