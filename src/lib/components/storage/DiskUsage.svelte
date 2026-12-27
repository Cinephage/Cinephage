<script lang="ts">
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

	const OUTSIDE_HELP =
		'Files on this disk that are not in your library: seeding downloads, backups, a recycle bin…';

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

	function plural(count: number, word: string): string {
		return `${count} ${word}${count === 1 ? '' : 's'}`;
	}

	function diskSummary(disk: Disk, index: number): string {
		return [
			disks.length > 1 ? `Disk ${index + 1}` : null,
			plural(disk.folders.length, 'folder'),
			disk.totalBytes === null ? null : `${disk.usedPercent}% used`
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
				class="tooltip shrink-0 cursor-help text-base-content/50 hover:text-base-content"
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
			<h3 class="text-sm font-semibold text-base-content/70">Disk usage</h3>
			<span class="text-xs text-base-content/60">
				Tracked media {formatBytes(storage.totalUsedBytes)} &middot; {plural(
					storage.movieCount,
					'movie'
				)} &middot; {storage.seriesCount} series &middot; {plural(storage.albumCount, 'album')}
			</span>
		</div>
		<a
			href={resolvePath('/settings/monitoring/status/folders')}
			class="btn -mr-2 gap-1 btn-ghost btn-xs"
		>
			Manage folders <ChevronRight class="h-3 w-3" />
		</a>
	</div>

	{#if disks.length === 0}
		<div class="p-4 text-sm text-base-content/60">No root folders yet</div>
	{/if}
	{#each disks as disk, index (disk.key)}
		<section
			class="p-4 {index > 0 ? 'border-t border-base-300' : ''}"
			aria-label={disks.length > 1 ? `Disk ${index + 1}` : 'Disk'}
		>
			<div class="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
				{#if disk.totalBytes === null}
					<div class="text-sm text-base-content/60">No disk data</div>
				{:else}
					<div class="text-xl font-bold">
						{formatBytes(disk.freeBytes)} free
						<span class="text-sm font-normal text-base-content/60">
							of {formatBytes(disk.totalBytes)}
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
							`${segment.label}: ${formatBytes(segment.bytes)} (${formatShare(segment.percent)} of the disk)`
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
						'Outside library',
						disk.outsideBytes,
						colorClass('outside', null),
						OUTSIDE_HELP
					)}
					{@render legendRow('Free', disk.freeBytes, colorClass('free', null))}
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
