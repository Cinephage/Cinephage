<script lang="ts" generics="T extends { id: number | string }">
	import { fromAction } from 'svelte/attachments';
	import MediaCard from '#lib/components/tmdb/MediaCard.svelte';
	import type { TmdbMediaItem } from '#lib/types/tmdb.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import { type Snippet } from 'svelte';
	import { fade } from 'svelte/transition';
	import { resolvePath } from '#lib/utils/routing.js';
	import { getTmdb } from '#lib/api/discover.js';
	import * as m from '#lib/paraglide/messages.js';
	import { dragScroll } from '#lib/actions/drag-scroll.js';

	let {
		title,
		items,
		link,
		endpoint,
		cardSnippet,
		getItemKey = (item: T) => item.id,
		onAddToLibrary,
		itemClass,
		excludeInLibrary,
		onPlainPage = false,
		selectable = false,
		isSelected,
		onToggleSelect
	}: {
		title: string;
		items: T[];
		link?: string;
		endpoint?: string;
		cardSnippet?: Snippet<[T]>;
		getItemKey?: (item: T) => string | number;
		onAddToLibrary?: (item: T) => void;
		itemClass?: string;
		excludeInLibrary?: boolean;
		/**
		 * The row sits on the plain page background, not on artwork. Browsers only scroll a row
		 * on the GPU when its background is opaque, so it gets the color of the page. Any other
		 * row gets its own layer, which changes how the edges of its text are smoothed.
		 */
		onPlainPage?: boolean;
		/** Multi-select mode pass-through for the default MediaCard rendering. */
		selectable?: boolean;
		isSelected?: (item: T) => boolean;
		onToggleSelect?: (item: T) => void;
	} = $props();

	const resolvedItemClass = $derived(
		itemClass ?? 'w-[calc((100%-2*0.75rem)/3)] sm:w-36 md:w-40 lg:w-44'
	);

	// Initialize with empty array, effect syncs from props
	let displayedItems = $state<T[]>([]);
	let page = $state(1);
	let loading = $state(false);
	let hasMore = $state(true);
	let retryAfter = $state(0);
	let container: HTMLElement;
	let showLeftArrow = $state(false);
	let showRightArrow = $state(true);
	let touched = $state(false);

	// The pointer-coarse classes only cover the main pointer. A touchscreen laptop has a
	// mouse or touchpad as its main one, so snapping follows the input last used there.
	function snapForTouch(node: HTMLElement) {
		const onPointerDown = (event: PointerEvent) => (touched = event.pointerType === 'touch');
		const onWheel = () => (touched = false);
		node.addEventListener('pointerdown', onPointerDown);
		node.addEventListener('wheel', onWheel, { passive: true });
		return () => {
			node.removeEventListener('pointerdown', onPointerDown);
			node.removeEventListener('wheel', onWheel);
		};
	}

	// Sync items from props
	$effect(() => {
		displayedItems = items;
		page = 1;
		hasMore = true;
		retryAfter = 0;
	});

	async function loadMore() {
		if (loading || !endpoint || !hasMore || Date.now() < retryAfter) return;
		loading = true;
		try {
			const next = page + 1;
			const data = (await getTmdb(endpoint, { page: String(next) })) as {
				results?: T[];
				total_pages?: number;
			};

			if (!data.results || data.results.length === 0) {
				hasMore = false;
				return;
			}

			// Advance the source page even if every result is a duplicate or filtered out.
			// Otherwise the same page is fetched repeatedly and can trigger the TMDB proxy rate limit.
			page = next;
			if (typeof data.total_pages === 'number' && next >= data.total_pages) {
				hasMore = false;
			}

			// Filter out duplicates
			const existingIds = new Set(displayedItems.map((i: T) => i.id));
			let newResults = data.results.filter((i: T) => !existingIds.has(i.id));

			// Filter out items in library if excludeInLibrary is true
			if (excludeInLibrary) {
				newResults = newResults.filter((i: T & { inLibrary?: boolean }) => !i.inLibrary);
			}

			if (newResults.length > 0) {
				displayedItems = [...displayedItems, ...newResults];
			}
		} catch (e) {
			// Prevent reactive effects from immediately retrying a failed request in a tight loop.
			retryAfter = Date.now() + 30_000;
			toasts.error(m.discover_failedToLoadMore(), {
				description: e instanceof Error ? e.message : m.discover_failedToLoadMore()
			});
		} finally {
			loading = false;
		}
	}

	function handleScroll() {
		if (!container) return;
		const { scrollLeft, scrollWidth, clientWidth } = container;

		showLeftArrow = scrollLeft > 0;
		showRightArrow = scrollLeft < scrollWidth - clientWidth - 10;

		// Load more when we're close to the end (within 200px)
		if (
			endpoint &&
			hasMore &&
			Date.now() >= retryAfter &&
			scrollWidth - (scrollLeft + clientWidth) < 200
		) {
			loadMore();
		}
	}

	function scroll(direction: 'left' | 'right') {
		if (!container) return;
		const [first, second] = container.children as unknown as HTMLElement[];
		// Stop at the start of a card. Without a second card there is nothing to measure.
		const step = second ? second.offsetLeft - first.offsetLeft : 0;
		const distance = container.clientWidth * 0.75 * (direction === 'left' ? -1 : 1);
		const target = container.scrollLeft + distance;
		container.scrollTo({
			left: step > 0 ? Math.round(target / step) * step : target,
			behavior: 'smooth'
		});
	}

	$effect(() => {
		if (container) handleScroll();
	});
</script>

<div class="group/section space-y-4">
	<div class="flex items-center justify-between px-1">
		<h2 class="flex items-center gap-2 text-lg font-semibold">
			{title}
		</h2>
		{#if link}
			<a href={resolvePath(link)} class="group/link btn gap-1 btn-ghost btn-sm">
				{m.common_viewAll()}
				<svg
					xmlns="http://www.w3.org/2000/svg"
					class="h-4 w-4 transition-transform group-hover/link:translate-x-1"
					fill="none"
					viewBox="0 0 24 24"
					stroke="currentColor"
				>
					<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 5l7 7-7 7" />
				</svg>
			</a>
		{/if}
	</div>

	<div class="group/carousel relative">
		{#if showLeftArrow}
			<button
				class="btn absolute top-1/2 left-0 z-20 btn-circle -translate-x-1/2 -translate-y-1/2 border-none bg-base-content text-base-100 opacity-0 shadow-lg transition-all duration-300 btn-sm group-hover/carousel:opacity-100"
				onclick={() => scroll('left')}
				transition:fade
				aria-label={m.sectionRow_scrollLeft()}
			>
				<svg
					xmlns="http://www.w3.org/2000/svg"
					class="h-5 w-5"
					fill="none"
					viewBox="0 0 24 24"
					stroke="currentColor"
				>
					<path
						stroke-linecap="round"
						stroke-linejoin="round"
						stroke-width="2"
						d="M15 19l-7-7 7-7"
					/>
				</svg>
			</button>
		{/if}

		<!-- Snapping is for touch only: with a wheel or touchpad it pulls the row back on
		     every step, and after a mouse drag it makes the row jump.
		     scroll-px-1 matches px-1: without it the first snap point sits 4px
		     into the row, and the row slides left by that much as soon as the
		     posters load and the browser re-snaps. -->
		<div
			bind:this={container}
			{@attach fromAction(dragScroll, () => ({}))}
			{@attach snapForTouch}
			onscroll={handleScroll}
			class={[
				'flex scroll-px-1 scrollbar-none gap-3 overflow-x-auto px-1 pb-4 sm:gap-4 pointer-coarse:snap-x pointer-coarse:snap-mandatory [&::-webkit-scrollbar]:hidden',
				touched && 'snap-x snap-mandatory',
				onPlainPage ? 'bg-base-100' : 'will-change-transform'
			]}
		>
			{#each displayedItems as item (getItemKey(item))}
				<div class={`flex-none snap-start ${resolvedItemClass}`}>
					{#if cardSnippet}
						{@render cardSnippet(item)}
					{:else}
						<!-- When no cardSnippet is provided, items are expected to be TmdbMediaItem -->
						<MediaCard
							item={item as unknown as TmdbMediaItem}
							onAddToLibrary={onAddToLibrary as ((item: TmdbMediaItem) => void) | undefined}
							{selectable}
							selected={isSelected?.(item) ?? false}
							onToggleSelect={onToggleSelect ? () => onToggleSelect(item) : undefined}
						/>
					{/if}
				</div>
			{/each}
			{#if loading}
				<div
					class="flex min-h-50 w-32 flex-none items-center justify-center sm:w-36 md:w-40 lg:w-44"
				>
					<span class="loading loading-md loading-spinner text-primary"></span>
				</div>
			{/if}
		</div>

		{#if showRightArrow}
			<button
				class="btn absolute top-1/2 right-0 z-20 btn-circle translate-x-1/2 -translate-y-1/2 border-none bg-base-content text-base-100 opacity-0 shadow-lg transition-all duration-300 btn-sm group-hover/carousel:opacity-100"
				onclick={() => scroll('right')}
				transition:fade
				aria-label={m.sectionRow_scrollRight()}
			>
				<svg
					xmlns="http://www.w3.org/2000/svg"
					class="h-5 w-5"
					fill="none"
					viewBox="0 0 24 24"
					stroke="currentColor"
				>
					<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 5l7 7-7 7" />
				</svg>
			</button>
		{/if}
	</div>
</div>
