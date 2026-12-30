<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import {
		ChevronUp,
		ChevronDown,
		Database,
		GripVertical,
		FlaskConical,
		Loader2,
		Lock,
		RotateCcw,
		Search,
		Zap,
		ToggleLeft,
		ToggleRight,
		Settings,
		Trash2
	} from '@lucide/svelte';
	import IndexerStatusBadge from './IndexerStatusBadge.svelte';
	import IndexerRow from './IndexerRow.svelte';
	import type { IndexerWithStatus, IndexerSort } from '#lib/types/indexer.js';

	interface Props {
		indexers: IndexerWithStatus[];
		selectedIds: Set<string>;
		sort: IndexerSort;
		canReorder: boolean;
		testingIds: Set<string>;
		togglingIds: Set<string>;
		prowlarrBaseUrl?: string | null;
		jackettBaseUrl?: string | null;
		onSelect: (id: string, selected: boolean) => void;
		onSelectAll: (selected: boolean) => void;
		onSort: (column: IndexerSort['column']) => void;
		onPrioritySortForReorder: () => void;
		onEdit: (indexer: IndexerWithStatus) => void;
		onDelete: (indexer: IndexerWithStatus) => void;
		onTest: (indexer: IndexerWithStatus) => void;
		onToggle: (indexer: IndexerWithStatus) => void;
		onReorder?: (indexerIds: string[]) => void;
	}

	let {
		indexers,
		selectedIds,
		sort,
		canReorder,
		testingIds,
		togglingIds,
		prowlarrBaseUrl = null,
		jackettBaseUrl = null,
		onSelect,
		onSelectAll,
		onSort,
		onPrioritySortForReorder,
		onEdit,
		onDelete,
		onTest,
		onToggle,
		onReorder
	}: Props = $props();

	let draggedIndex = $state<number | null>(null);
	let dragOverIndex = $state<number | null>(null);
	let reorderMode = $state(false);

	const allSelected = $derived(indexers.length > 0 && indexers.every((i) => selectedIds.has(i.id)));
	const someSelected = $derived(indexers.some((i) => selectedIds.has(i.id)) && !allSelected);
	const reorderDisabledReason = $derived(canReorder ? '' : m.settings_indexers_clearFiltersHint());

	function isProwlarrIndexer(indexer: IndexerWithStatus): boolean {
		if (!prowlarrBaseUrl || indexer.definitionId !== 'prowlarr') return false;
		if (indexer.settings?.aggregate === 'true') return true;
		const base = prowlarrBaseUrl.replace(/\/+$/, '');
		if (!indexer.baseUrl.startsWith(base + '/')) return false;
		const suffix = indexer.baseUrl.slice(base.length + 1).replace(/\/+$/, '');
		return /^\d+$/.test(suffix);
	}

	function isJackettIndexer(indexer: IndexerWithStatus): boolean {
		if (!jackettBaseUrl) return false;
		const base = jackettBaseUrl.replace(/\/+$/, '');
		return (
			indexer.baseUrl.startsWith(base + '/api/v2.0/indexers/') &&
			indexer.baseUrl.includes('/results/torznab')
		);
	}

	function isSortedBy(column: IndexerSort['column']): boolean {
		return sort.column === column;
	}

	function isAscending(): boolean {
		return sort.direction === 'asc';
	}

	function toggleReorderMode() {
		if (!reorderMode && !canReorder) return;

		reorderMode = !reorderMode;
		draggedIndex = null;
		dragOverIndex = null;

		if (reorderMode) {
			onPrioritySortForReorder();
		}
	}

	function handleDragStart(event: DragEvent, index: number) {
		if (!reorderMode) return;
		draggedIndex = index;
		if (event.dataTransfer) {
			event.dataTransfer.effectAllowed = 'move';
			event.dataTransfer.setData('text/plain', String(index));
		}
	}

	function handleDragOver(event: DragEvent, index: number) {
		if (!reorderMode || draggedIndex === null) return;
		event.preventDefault();
		dragOverIndex = index;
	}

	function handleDragLeave() {
		dragOverIndex = null;
	}

	function handleDrop(event: DragEvent, dropIndex: number) {
		if (!reorderMode || draggedIndex === null || !onReorder) return;
		event.preventDefault();

		if (draggedIndex !== dropIndex) {
			const reordered = [...indexers];
			const [moved] = reordered.splice(draggedIndex, 1);
			reordered.splice(dropIndex, 0, moved);
			onReorder(reordered.map((i) => i.id));
		}

		draggedIndex = null;
		dragOverIndex = null;
	}

	function handleDragEnd() {
		draggedIndex = null;
		dragOverIndex = null;
	}

	function moveIndexer(fromIndex: number, toIndex: number) {
		if (!onReorder || !reorderMode) return;
		if (toIndex < 0 || toIndex >= indexers.length || fromIndex === toIndex) return;

		const reordered = [...indexers];
		const [moved] = reordered.splice(fromIndex, 1);
		reordered.splice(toIndex, 0, moved);
		onReorder(reordered.map((i) => i.id));
	}

	$effect(() => {
		if (!canReorder && reorderMode) {
			reorderMode = false;
			draggedIndex = null;
			dragOverIndex = null;
		}
	});
</script>

{#if indexers.length === 0}
	<div class="flex flex-col items-center justify-center py-12 text-base-content/60">
		<Database class="mb-4 h-12 w-12" />
		<p class="text-lg font-medium">{m.settings_indexers_noIndexersConfigured()}</p>
		<p class="text-sm">{m.settings_indexers_addIndexerHint()}</p>
	</div>
{:else}
	<div class="space-y-3 overflow-x-hidden sm:hidden">
		<div class="rounded-lg border border-base-300/80 bg-base-100 px-3 py-2 shadow-sm">
			<div class="flex items-center justify-between gap-2">
				<label class="flex items-center gap-2 text-xs font-medium">
					<input
						type="checkbox"
						class="checkbox checkbox-sm checkbox-primary"
						checked={allSelected}
						indeterminate={someSelected}
						onchange={(e) => onSelectAll(e.currentTarget.checked)}
					/>
					{m.activity_searches_selectAll()}
				</label>
				<span class="text-xs text-base-content/60">
					{m.common_selected({ count: selectedIds.size })}
				</span>
			</div>

			{#if onReorder}
				<div class="mt-2 border-t border-base-300/70 pt-2">
					<div class="flex items-center justify-between gap-2">
						<div
							class="text-xs font-medium {reorderMode ? 'text-primary' : 'text-base-content/70'}"
						>
							{reorderMode ? m.nntp_reorderModeActive() : m.nntp_priorityReordering()}
						</div>
						<button
							class="btn gap-1 btn-xs {reorderMode ? 'btn-selected' : 'btn-ghost'}"
							onclick={toggleReorderMode}
							disabled={!canReorder}
							title={reorderDisabledReason}
						>
							<GripVertical class="h-3.5 w-3.5" />
							{reorderMode ? m.settings_indexers_done() : m.nntp_reorder()}
						</button>
					</div>
					<p class="mt-1 text-xs text-base-content/60">
						{#if canReorder}
							{reorderMode ? m.nntp_reorderHintActive() : m.settings_indexers_enableReorderHint()}
						{:else}
							{m.nntp_clearFiltersToReorder()}
						{/if}
					</p>
				</div>
			{/if}
		</div>

		{#each indexers as indexer, index (indexer.id)}
			<div
				role="listitem"
				class="rounded-xl border bg-base-100 p-3 transition-all duration-150 {selectedIds.has(
					indexer.id
				)
					? 'border-primary/50 ring-1 ring-primary/30'
					: 'border-base-300/80'} {dragOverIndex === index
					? 'border-primary/70 bg-primary/5'
					: ''} {draggedIndex === index ? 'opacity-60' : ''} min-w-0"
				draggable={reorderMode}
				ondragstart={(e) => handleDragStart(e, index)}
				ondragover={(e) => handleDragOver(e, index)}
				ondragleave={handleDragLeave}
				ondrop={(e) => handleDrop(e, index)}
				ondragend={handleDragEnd}
			>
				<div class="mb-2 flex items-start justify-between gap-2">
					<div class="flex min-w-0 items-start gap-2.5">
						{#if reorderMode}
							<div class="mt-0.5 flex h-5 w-5 items-center justify-center">
								<GripVertical class="h-4 w-4 text-base-content/60" />
							</div>
						{:else}
							<input
								type="checkbox"
								class="checkbox checkbox-sm checkbox-primary"
								checked={selectedIds.has(indexer.id)}
								onchange={(e) => onSelect(indexer.id, e.currentTarget.checked)}
							/>
						{/if}
						<div class="min-w-0">
							<div class="flex flex-wrap items-center gap-2">
								<button class="link text-sm font-bold link-hover" onclick={() => onEdit(indexer)}>
									{indexer.name}
								</button>
								<IndexerStatusBadge
									enabled={indexer.enabled}
									consecutiveFailures={indexer.status?.consecutiveFailures ?? 0}
									lastFailure={indexer.status?.lastFailure}
									disabledUntil={indexer.status?.disabledUntil}
									jackettManaged={isJackettIndexer(indexer)}
								/>
							</div>
							<div class="mt-0.5 flex flex-wrap items-center gap-1">
								<span class="text-xs text-base-content/60">
									{indexer.definitionName ?? indexer.definitionId}
								</span>
								{#if isProwlarrIndexer(indexer)}
									<span class="badge badge-xs badge-primary">Prowlarr</span>
									{#if indexer.orphaned}
										<span class="badge badge-xs badge-error">
											{m.settings_indexers_badgeDeleted()}
										</span>
									{:else if indexer.upstreamEnabled === false}
										<span class="badge badge-xs badge-warning">
											{m.settings_indexers_badgeDisabledInProwlarr()}
										</span>
									{/if}
								{:else if isJackettIndexer(indexer)}
									<span class="badge badge-xs badge-secondary">Jackett</span>
									{#if indexer.orphaned}
										<span class="badge badge-xs badge-error">
											{m.settings_indexers_badgeDeleted()}
										</span>
									{/if}
								{/if}
							</div>
						</div>
					</div>
					<div class="flex shrink-0 items-center gap-1">
						{#if reorderMode}
							<button
								class="btn btn-ghost btn-xs"
								onclick={() => moveIndexer(index, index - 1)}
								disabled={index === 0}
								title={m.action_moveUp()}
								aria-label={m.action_moveUp()}
							>
								<ChevronUp class="h-3.5 w-3.5" />
							</button>
							<button
								class="btn btn-ghost btn-xs"
								onclick={() => moveIndexer(index, index + 1)}
								disabled={index === indexers.length - 1}
								title={m.action_moveDown()}
								aria-label={m.action_moveDown()}
							>
								<ChevronDown class="h-3.5 w-3.5" />
							</button>
						{/if}
						<span class="badge shrink-0 badge-outline badge-sm">{indexer.priority}</span>
					</div>
				</div>

				<div class="mb-3 flex items-center gap-2">
					<span class="badge badge-outline badge-sm capitalize">{indexer.protocol}</span>
					<div class="flex shrink-0 items-center gap-1.5 text-xs text-base-content/60">
						<Zap
							class="h-3.5 w-3.5 {indexer.enableAutomaticSearch
								? 'text-success'
								: 'text-base-content/30'}"
						/>
						<Search
							class="h-3.5 w-3.5 {indexer.enableInteractiveSearch
								? 'text-success'
								: 'text-base-content/30'}"
						/>
					</div>
					<span
						class="min-w-0 flex-1 truncate font-mono text-xs text-base-content/60"
						title={indexer.baseUrl}
					>
						{indexer.baseUrl}
					</span>
				</div>

				<div class="grid grid-cols-4 gap-1.5">
					<button
						class="btn btn-ghost btn-xs"
						onclick={() => onTest(indexer)}
						disabled={testingIds.has(indexer.id) || reorderMode}
						title={m.common_testConnection()}
						aria-label={m.common_testConnection()}
					>
						{#if testingIds.has(indexer.id)}
							<Loader2 class="h-4 w-4 animate-spin" />
						{:else}
							<FlaskConical class="h-4 w-4" />
						{/if}
					</button>
					<button
						class="btn btn-ghost btn-xs"
						onclick={() => onToggle(indexer)}
						disabled={testingIds.has(indexer.id) ||
							togglingIds.has(indexer.id) ||
							reorderMode ||
							(indexer.upstreamEnabled === false && !indexer.orphaned)}
						title={indexer.orphaned
							? m.settings_indexers_orphanedRestoreHint()
							: indexer.upstreamEnabled === false
								? m.settings_indexers_disabledInProwlarrHint()
								: indexer.enabled
									? m.action_disable()
									: m.action_enable()}
						aria-label={indexer.orphaned
							? m.settings_indexers_orphanedRestoreAria()
							: indexer.upstreamEnabled === false
								? m.settings_indexers_lockedAria()
								: indexer.enabled
									? m.settings_indexers_disableAria()
									: m.settings_indexers_enableAria()}
					>
						{#if togglingIds.has(indexer.id)}
							<Loader2 class="h-4 w-4 animate-spin" />
						{:else if indexer.orphaned}
							<RotateCcw class="h-4 w-4 text-error" />
						{:else if indexer.upstreamEnabled === false}
							<Lock class="h-4 w-4 text-warning" />
						{:else if indexer.enabled}
							<ToggleRight class="h-4 w-4 text-success" />
						{:else}
							<ToggleLeft class="h-4 w-4" />
						{/if}
					</button>
					<button
						class="btn btn-ghost btn-xs"
						onclick={() => onEdit(indexer)}
						disabled={reorderMode}
						title={m.settings_indexers_edit()}
						aria-label={m.settings_indexers_edit()}
					>
						<Settings class="h-4 w-4" />
					</button>
					<button
						class="btn btn-ghost text-error btn-xs"
						onclick={() => onDelete(indexer)}
						disabled={reorderMode}
						title={m.settings_indexers_delete()}
						aria-label={m.settings_indexers_delete()}
					>
						<Trash2 class="h-4 w-4" />
					</button>
				</div>
			</div>
		{/each}
	</div>

	<div class="hidden overflow-x-auto sm:block">
		{#if onReorder}
			<div class="flex items-center justify-end border-b border-base-300 px-4 py-2">
				<button
					class="btn btn-sm {reorderMode ? 'btn-selected' : 'btn-ghost'}"
					onclick={toggleReorderMode}
					disabled={!canReorder}
					title={reorderDisabledReason}
				>
					<GripVertical class="h-4 w-4" />
					{reorderMode ? m.nntp_doneReordering() : m.nntp_reorderPriorities()}
				</button>
			</div>
		{/if}

		{#if reorderMode}
			<div class="flex items-center gap-2 bg-info/10 px-4 py-2 text-sm text-info">
				<GripVertical class="h-4 w-4" />
				{m.settings_indexers_dragToReorder()}
			</div>
		{/if}

		<table class="table table-sm">
			<thead>
				<tr>
					<th class="w-10">
						{#if reorderMode}
							<GripVertical class="mx-auto h-4 w-4 text-base-content/60" />
						{:else}
							<input
								type="checkbox"
								class="checkbox checkbox-sm checkbox-primary"
								checked={allSelected}
								indeterminate={someSelected}
								onchange={(e) => onSelectAll(e.currentTarget.checked)}
							/>
						{/if}
					</th>
					<th class="w-24">
						<button
							class="flex items-center gap-1 hover:text-primary"
							onclick={() => onSort('enabled')}
							disabled={reorderMode}
						>
							{m.common_status()}
							{#if isSortedBy('enabled') && !reorderMode}
								{#if isAscending()}
									<ChevronUp class="h-3 w-3" />
								{:else}
									<ChevronDown class="h-3 w-3" />
								{/if}
							{/if}
						</button>
					</th>
					<th>
						<button
							class="flex items-center gap-1 hover:text-primary"
							onclick={() => onSort('name')}
							disabled={reorderMode}
						>
							{m.common_name()}
							{#if isSortedBy('name') && !reorderMode}
								{#if isAscending()}
									<ChevronUp class="h-3 w-3" />
								{:else}
									<ChevronDown class="h-3 w-3" />
								{/if}
							{/if}
						</button>
					</th>
					<th>{m.settings_indexers_colDefinition()}</th>
					<th>
						<button
							class="flex items-center gap-1 hover:text-primary"
							onclick={() => onSort('protocol')}
							disabled={reorderMode}
						>
							{m.common_protocol()}
							{#if isSortedBy('protocol') && !reorderMode}
								{#if isAscending()}
									<ChevronUp class="h-3 w-3" />
								{:else}
									<ChevronDown class="h-3 w-3" />
								{/if}
							{/if}
						</button>
					</th>
					<th class="text-center">{m.settings_indexers_colSearch()}</th>
					<th class="text-center">
						<button
							class="mx-auto flex items-center gap-1 hover:text-primary"
							onclick={() => onSort('priority')}
							disabled={reorderMode}
						>
							{m.common_priority()}
							{#if isSortedBy('priority') && !reorderMode}
								{#if isAscending()}
									<ChevronUp class="h-3 w-3" />
								{:else}
									<ChevronDown class="h-3 w-3" />
								{/if}
							{/if}
						</button>
					</th>
					<th>{m.settings_indexers_colUrl()}</th>
					<th class="pl-4! text-start">{m.common_actions()}</th>
				</tr>
			</thead>
			<tbody>
				{#each indexers as indexer, index (indexer.id)}
					<IndexerRow
						{indexer}
						selected={selectedIds.has(indexer.id)}
						testing={testingIds.has(indexer.id)}
						toggling={togglingIds.has(indexer.id)}
						{reorderMode}
						isDragOver={dragOverIndex === index}
						isDragging={draggedIndex === index}
						{prowlarrBaseUrl}
						{jackettBaseUrl}
						{onSelect}
						{onEdit}
						{onDelete}
						{onTest}
						{onToggle}
						onDragStart={(e) => handleDragStart(e, index)}
						onDragOver={(e) => handleDragOver(e, index)}
						onDragLeave={handleDragLeave}
						onDrop={(e) => handleDrop(e, index)}
						onDragEnd={handleDragEnd}
					/>
				{/each}
			</tbody>
		</table>
	</div>
{/if}
