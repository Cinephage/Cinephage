<script lang="ts">
	import type { Snippet } from 'svelte';
	import { Pin } from '@lucide/svelte';
	import * as m from '#lib/paraglide/messages.js';
	import {
		canShiftCard,
		dashboardBlocks,
		dropCard,
		shiftCard,
		type DashboardCard,
		type DashboardCardId
	} from '#lib/shared/dashboard-layout.js';
	import DashboardCardFrame from './DashboardCardFrame.svelte';

	interface Props {
		cards: DashboardCard[];
		editing: boolean;
		/** Cards with nothing to show now; they keep their place in the layout. */
		empty: DashboardCardId[];
		card: Snippet<[DashboardCardId]>;
	}

	let { cards = $bindable(), editing, empty, card }: Props = $props();

	const LABELS: Record<DashboardCardId, () => string> = {
		latest: m.dashboard_latest_title,
		attention: m.activity_importJobsCardNeedsAttention,
		downloads: m.dashboard_stats_downloads,
		inventory: m.nav_library,
		recentMovies: m.dashboard_recentMovies_title,
		recentSeries: m.dashboard_recentTvShows_title,
		recentMusic: m.dashboard_recentMusic_title,
		missingEpisodes: m.dashboard_missingEpisodes_title,
		missingAlbums: m.dashboard_missingAlbums_title,
		comingUp: m.calendar_comingUp,
		recentHistory: m.dashboard_recentHistory_title
	};

	const blocks = $derived(
		dashboardBlocks(cards.filter(({ id, pinned }) => pinned && (editing || !empty.includes(id))))
	);
	const unpinned = $derived(cards.filter(({ pinned }) => !pinned));

	let dragged = $state<DashboardCardId | null>(null);
	let over = $state<{ id: DashboardCardId; after: boolean } | null>(null);

	function update(id: DashboardCardId, change: Partial<DashboardCard>) {
		cards = cards.map((entry) => (entry.id === id ? { ...entry, ...change } : entry));
	}

	function endDrag() {
		dragged = null;
		over = null;
	}

	function drop() {
		if (dragged && over) cards = dropCard(cards, dragged, over.id, over.after);
		endDrag();
	}
</script>

{#snippet slot(entry: DashboardCard)}
	{#if editing}
		<DashboardCardFrame
			label={LABELS[entry.id]()}
			width={entry.width}
			dragging={dragged === entry.id}
			dropSide={dragged && dragged !== entry.id && over?.id === entry.id
				? over.after
					? 'after'
					: 'before'
				: null}
			canMoveUp={canShiftCard(cards, entry.id, -1)}
			canMoveDown={canShiftCard(cards, entry.id, 1)}
			onMove={(step) => (cards = shiftCard(cards, entry.id, step))}
			onWidth={(width) => update(entry.id, { width })}
			onUnpin={() => update(entry.id, { pinned: false })}
			onDragStart={() => (dragged = entry.id)}
			onDragEnd={endDrag}
			onDragOver={(after) => (over = { id: entry.id, after })}
			onDrop={drop}
		>
			{@render card(entry.id)}
		</DashboardCardFrame>
	{:else}
		{@render card(entry.id)}
	{/if}
{/snippet}

{#if editing && unpinned.length > 0}
	<section class="rounded-box bg-base-200 px-5 py-4">
		<h2 class="font-semibold">{m.dashboard_customize_unpinned()}</h2>
		<div class="mt-3 flex flex-wrap gap-2">
			{#each unpinned as { id } (id)}
				<button type="button" class="btn btn-sm" onclick={() => update(id, { pinned: true })}>
					<Pin class="h-4 w-4" />
					{LABELS[id]()}
				</button>
			{/each}
		</div>
	</section>
{/if}

{#each blocks as block (block.full?.id ?? block.main[0]?.card.id ?? block.side[0].id)}
	{#if block.full}
		{@render slot(block.full)}
	{:else}
		<!-- One card on each side reads as a row: same height. -->
		{const row = $derived(!editing && block.main.length === 1 && block.side.length === 1)}
		<div
			class={[
				'grid gap-6',
				{ 'xl:grid-cols-[minmax(0,1fr)_25rem]': block.main.length > 0 && block.side.length > 0 }
			]}
		>
			{#if block.main.length > 0}
				<div
					class={[
						'grid min-w-0 gap-x-6 gap-y-7 lg:grid-cols-2',
						{ 'content-start': !row },
						editing ? 'items-start' : '*:*:h-full'
					]}
				>
					{#each block.main as { card: entry, half } (entry.id)}
						<div class={['min-w-0', { 'lg:col-span-2': !half }]}>{@render slot(entry)}</div>
					{/each}
				</div>
			{/if}
			{#if block.side.length > 0}
				<div
					class={[
						'grid min-w-0 gap-6',
						row ? '*:*:h-full' : 'content-start items-start lg:max-xl:grid-cols-2'
					]}
				>
					{#each block.side as entry (entry.id)}
						<div class="min-w-0">{@render slot(entry)}</div>
					{/each}
				</div>
			{/if}
		</div>
	{/if}
{/each}
