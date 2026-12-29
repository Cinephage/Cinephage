<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import { ChevronRight, CircleQuestionMark } from '@lucide/svelte';
	import { resolvePath } from '#lib/utils/routing.js';
	import type { RootFolderBreakdownItem, StorageSummary } from './utils.js';
	import { formatBytes } from './utils.js';
	import { groupFoldersByDisk, type Disk, type DiskSegment } from './disk-usage.js';

	interface Props {
		storage: Pick<StorageSummary, 'totalUsedBytes' | 'movieCount' | 'seriesCount' | 'albumCount'>;
		rootFolderBreakdown: RootFolderBreakdownItem[];
	}

	let { storage, rootFolderBreakdown }: Props = $props();

	// Side by side these stay apart for color-blind readers too.
	const SLOT_COLORS = ['bg-primary', 'bg-secondary', 'bg-warning/75', 'bg-accent/75'];

	const disks = $derived(groupFoldersByDisk(rootFolderBreakdown));

	function colorClass(kind: DiskSegment['kind'], slot: number | null): string {
		if (kind === 'outside') return 'outside-library';
		if (kind === 'free') return 'bg-base-content/10';
		return slot === null ? 'bg-base-content/60' : SLOT_COLORS[slot];
	}

	function formatShare(percent: number): string {
		return percent < 1 ? '<1%' : `${Math.round(percent)}%`;
	}

	function segmentLabel(segment: DiskSegment, disk: Disk): string {
		if (segment.kind === 'outside') return m.storage_outsideLibrary();
		if (segment.kind === 'free') return m.storage_freeLabel();
		if (segment.kind === 'smaller') {
			const count = disk.folders.filter((folder) => folder.slot === null).length;
			return m.storage_smallerFolders({ count });
		}
		return segment.label;
	}

	function diskSummary(disk: Disk, index: number): string {
		return [
			disks.length > 1 ? m.storage_diskNumber({ number: index + 1 }) : null,
			m.storage_foldersCount({ count: disk.folders.length }),
			disk.totalBytes === null ? null : m.storage_percentUsed({ percent: disk.usedPercent ?? 0 })
		]
			.filter((part) => part !== null)
			.join(' · ');
	}
</script>

{#snippet legendRow(label: string, bytes: number, color: string, help?: string)}
	<li class="flex min-w-0 items-center gap-2 text-sm">
		<span class="h-2.5 w-2.5 shrink-0 rounded-sm {color}"></span>
		<span class="truncate" title={label}>{label}</span>
		{#if help}
			<button
				type="button"
				class="tooltip tooltip-left shrink-0 cursor-help text-base-content/60 hover:text-base-content"
				data-tip={help}
				aria-label={help}
			>
				<CircleQuestionMark class="h-4 w-4" />
			</button>
		{/if}
		<span class="ml-auto shrink-0 font-semibold tabular-nums">{formatBytes(bytes)}</span>
	</li>
{/snippet}

<div class="card mt-4 bg-base-200">
	<div
		class="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-b border-base-300 px-4 py-3"
	>
		<div class="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
			<h3 class="text-sm font-semibold text-base-content/70">{m.storage_diskUsage()}</h3>
			<span class="text-xs text-base-content/60">
				{m.storage_tracked()}
				{formatBytes(storage.totalUsedBytes)} &middot; {m.storage_moviesSeries({
					movies: storage.movieCount,
					series: storage.seriesCount,
					albums: storage.albumCount
				})}
			</span>
		</div>
		<a
			href={resolvePath('/settings/monitoring/status/folders')}
			class="btn -mr-2 gap-1 btn-ghost btn-xs"
		>
			{m.storage_manageFolders()}
			<ChevronRight class="h-3 w-3" />
		</a>
	</div>

	{#if disks.length === 0}
		<div class="p-4 text-sm text-base-content/60">{m.storage_noRootFolders()}</div>
	{/if}
	{#each disks as disk, index (disk.key)}
		<section
			class="p-4 {index > 0 ? 'border-t border-base-300' : ''}"
			aria-label={disks.length > 1
				? m.storage_diskNumber({ number: index + 1 })
				: m.storage_diskUsage()}
		>
			<div class="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
				{#if disk.totalBytes === null}
					<div class="text-sm text-base-content/60">{m.storage_noDiskData()}</div>
				{:else}
					<div class="text-xl font-bold">
						{m.storage_free({ size: formatBytes(disk.freeBytes) })}
						<span class="text-sm font-normal text-base-content/60">
							{m.storage_ofTotal({ total: formatBytes(disk.totalBytes) })}
						</span>
					</div>
				{/if}
				<div class="text-sm text-base-content/60">
					{diskSummary(disk, index)}
				</div>
			</div>
			{#if disk.segments.length > 0}
				<div class="mt-2.5 flex h-3.5 gap-0.5 overflow-hidden rounded">
					{#each disk.segments as segment (segment.key)}
						{const text = $derived(
							m.storage_segmentText({
								label: segmentLabel(segment, disk),
								size: formatBytes(segment.bytes),
								share: formatShare(segment.percent)
							})
						)}
						<!-- The minimum width keeps a tiny folder visible. -->
						<div
							class="h-full min-w-[3px] transition-[filter] hover:brightness-125 {colorClass(
								segment.kind,
								segment.slot
							)}"
							style="flex: {segment.percent} 1 0"
							title={text}
							role="img"
							aria-label={text}
						></div>
					{/each}
				</div>
			{/if}
			<ul
				class="mt-3.5 grid grid-cols-[repeat(auto-fill,minmax(min(100%,13rem),1fr))] gap-x-8 gap-y-2"
			>
				{#each disk.folders as folder (folder.id)}
					{@render legendRow(folder.name, folder.usedBytes, colorClass('folder', folder.slot))}
				{/each}
				{#if disk.totalBytes !== null}
					{@render legendRow(
						m.storage_outsideLibrary(),
						disk.outsideBytes,
						colorClass('outside', null),
						m.storage_outsideHelp()
					)}
					{@render legendRow(m.storage_freeLabel(), disk.freeBytes, colorClass('free', null))}
				{/if}
			</ul>
		</section>
	{/each}
</div>

<style>
	/* Hatched, so it does not read as one more folder. */
	.outside-library {
		background: repeating-linear-gradient(
			135deg,
			color-mix(in oklab, var(--color-base-content) 50%, transparent) 0 4px,
			color-mix(in oklab, var(--color-base-content) 30%, transparent) 4px 7px
		);
	}
</style>
