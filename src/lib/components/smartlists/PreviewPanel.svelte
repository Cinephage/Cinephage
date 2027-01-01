<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import type { SmartListMediaType } from '#lib/server/smartlists/types.js';
	import {
		AlertCircle,
		Check,
		ChevronLeft,
		ChevronRight,
		RefreshCw,
		Star,
		Image,
		Download
	} from '@lucide/svelte';
	import { getPosterUrl } from '#lib/utils/poster-url.js';

	interface PreviewItem {
		id: number;
		title?: string;
		name?: string;
		poster_path: string | null;
		vote_average: number;
		release_date?: string;
		first_air_date?: string;
		overview?: string;
		inLibrary?: boolean;
	}

	interface DebugData {
		timestamp: string;
		listType: string;
		configuration: {
			mediaType: string;
			filters?: Record<string, unknown>;
			sortBy: string;
			itemLimit: number;
			excludeInLibrary: boolean;
			listSourceType?: string;
			presetId?: string;
			presetProvider?: string;
			externalSourceConfig?: Record<string, unknown>;
		};
		pagination: {
			page: number;
			totalPages: number;
			totalResults: number;
			unfilteredTotal: number;
		};
		items: PreviewItem[];
		failedItems?: Array<{
			imdbId?: string;
			title: string;
			year?: number;
			error?: string;
		}>;
		metadata?: {
			resolvedCount?: number;
			failedCount?: number;
			duplicatesRemoved?: number;
		};
	}

	interface Props {
		items: PreviewItem[];
		loading: boolean;
		error: string | null;
		page: number;
		totalResults: number;
		totalPages: number;
		mediaType: SmartListMediaType;
		itemLimit: number;
		unfilteredTotal: number;
		onPageChange: (page: number) => void;
		onRetry: () => void;
		debugData?: DebugData;
	}

	let {
		items,
		loading,
		error,
		page,
		totalResults,
		totalPages,
		mediaType,
		itemLimit,
		unfilteredTotal,
		onPageChange,
		onRetry,
		debugData
	}: Props = $props();

	const isLimited = $derived(unfilteredTotal > itemLimit);
	const maxGridItems = 8;
	const gridItems = $derived(items.slice(0, maxGridItems));
	const inLibraryCount = $derived(gridItems.filter((item) => item.inLibrary).length);

	function downloadDebugJson() {
		if (!debugData) return;

		const blob = new Blob([JSON.stringify(debugData, null, 2)], { type: 'application/json' });
		const url = URL.createObjectURL(blob);
		const a = document.createElement('a');
		a.href = url;
		a.download = `smartlist-debug-${Date.now()}.json`;
		a.click();
		URL.revokeObjectURL(url);
	}

	function getTitle(item: PreviewItem): string {
		return item.title ?? item.name ?? m.common_unknown();
	}

	const mediaLabel = $derived(
		mediaType === 'movie' ? m.smartlists_preview_movies() : m.smartlists_preview_tvShows()
	);
	const hasMultiplePages = $derived(totalPages > 1);
</script>

<section class="rounded-2xl border border-base-content/10 bg-base-100 p-4 sm:p-5">
	<div class="flex flex-wrap items-center gap-2">
		<h2 class="text-sm font-semibold">{m.smartlists_preview_title()}</h2>
		<span class="text-xs text-base-content/60">{m.smartlists_preview_sub()}</span>
		<div class="ml-auto flex flex-wrap items-center gap-1.5">
			{#if !loading && !error}
				{#if isLimited}
					<span class="badge badge-ghost badge-sm">
						{m.smartlists_preview_top({
							limit: itemLimit,
							total: totalResults.toLocaleString()
						})}
					</span>
				{:else}
					<span class="badge badge-ghost badge-sm">
						{m.smartlists_preview_count({
							count: totalResults.toLocaleString(),
							mediaType: mediaLabel
						})}
					</span>
				{/if}
			{/if}
			{#if debugData && !loading}
				<button
					class="btn btn-square btn-ghost btn-xs"
					onclick={downloadDebugJson}
					title={m.smartlists_preview_debugJson()}
					aria-label={m.smartlists_preview_debugJson()}
				>
					<Download class="h-3.5 w-3.5" />
				</button>
			{/if}
			{#if loading}
				<RefreshCw class="h-4 w-4 animate-spin text-base-content/60" />
			{/if}
		</div>
	</div>

	<div class="mt-3 min-h-48">
		{#if error}
			<div class="flex h-48 flex-col items-center justify-center gap-3">
				<AlertCircle class="h-8 w-8 text-error" />
				<p class="text-center text-sm text-base-content/70">{error}</p>
				<button class="btn btn-ghost btn-sm" onclick={onRetry}>
					<RefreshCw class="h-4 w-4" />
					{m.smartlists_preview_retry()}
				</button>
			</div>
		{:else if loading && items.length === 0}
			<div class="grid grid-cols-4 gap-2.5 sm:gap-3">
				{#each Array(maxGridItems) as _, i (i)}
					<div class="animate-pulse">
						<div class="aspect-2/3 rounded-xl bg-base-300"></div>
					</div>
				{/each}
			</div>
		{:else if items.length === 0}
			<div class="flex h-48 flex-col items-center justify-center">
				<p class="text-center text-sm text-base-content/60">
					{m.smartlists_preview_noMatch({ mediaType: mediaLabel })}<br />
					{m.smartlists_preview_tryAdjusting()}
				</p>
			</div>
		{:else}
			<div class="relative">
				{#if loading}
					<div
						class="absolute inset-0 z-10 flex items-center justify-center rounded-lg bg-base-100/80 backdrop-blur-sm"
					>
						<div class="flex flex-col items-center gap-2">
							<RefreshCw class="h-8 w-8 animate-spin text-primary" />
							<span class="text-sm text-base-content/70">{m.smartlists_preview_loading()}</span>
						</div>
					</div>
				{/if}

				<div class="grid grid-cols-4 gap-2.5 sm:gap-3">
					{#each gridItems as item (item.id)}
						<div class="group relative">
							<div
								class="relative aspect-2/3 overflow-hidden rounded-xl bg-base-300 shadow-sm transition-shadow duration-200 group-hover:shadow-lg"
							>
								{#if item.poster_path}
									<img
										src={getPosterUrl(item.poster_path, 'w185')}
										alt={getTitle(item)}
										class="h-full w-full object-cover transition-transform duration-300 group-hover:scale-105"
										loading="lazy"
									/>
								{:else}
									<div class="flex h-full w-full items-center justify-center bg-base-200">
										<Image class="h-7 w-7 text-base-content/20" />
									</div>
								{/if}

								{#if item.vote_average > 0}
									<span
										class="absolute bottom-1.5 left-1.5 inline-flex items-center gap-1 rounded-full bg-black/70 px-1.5 py-0.5 text-[11px] font-bold text-white backdrop-blur-sm"
									>
										<Star class="size-2.5 fill-amber-400 text-amber-400" />
										{item.vote_average.toFixed(1)}
									</span>
								{/if}

								{#if item.inLibrary}
									<span
										class="absolute top-1.5 right-1.5 grid size-5 place-items-center rounded-full bg-success text-success-content shadow ring-2 ring-base-100"
										title={m.smartlists_preview_inLibrary()}
									>
										<Check class="size-3" strokeWidth={3} />
									</span>
								{/if}
							</div>
						</div>
					{/each}
				</div>
			</div>

			<div class="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-base-content/60">
				<span class="inline-flex items-center gap-1.5">
					<span
						class="grid size-3.5 place-items-center rounded-full bg-success text-success-content"
					>
						<Check class="size-2" strokeWidth={3} />
					</span>
					{m.smartlists_preview_inLibrary()}
				</span>
				<span class="inline-flex items-center gap-1.5">
					<span class="size-3.5 rounded-full border border-base-content/30"></span>
					{m.smartlists_preview_notInLibrary()}
				</span>
				<span class="ml-auto">
					{m.smartlists_preview_inLibSummary({
						count: inLibraryCount,
						shown: gridItems.length
					})}
				</span>
			</div>
		{/if}
	</div>

	{#if hasMultiplePages && !error && items.length > 0}
		<div class="mt-4 flex items-center justify-center gap-3 border-t border-base-content/10 pt-3">
			<button
				class="btn gap-1 btn-ghost btn-xs"
				onclick={() => onPageChange(page - 1)}
				disabled={page <= 1 || loading}
				aria-label={m.common_previousPage()}
			>
				<ChevronLeft class="h-3.5 w-3.5" />
				{m.smartlists_preview_prev()}
			</button>
			<span class="rounded-full bg-base-200 px-3 py-0.5 text-xs font-medium">
				{m.smartlists_preview_pageOf({ page, totalPages })}
			</span>
			<button
				class="btn gap-1 btn-ghost btn-xs"
				onclick={() => onPageChange(page + 1)}
				disabled={page >= totalPages || loading}
				aria-label={m.common_nextPage()}
			>
				{m.smartlists_preview_next()}
				<ChevronRight class="h-3.5 w-3.5" />
			</button>
		</div>
	{/if}
</section>
