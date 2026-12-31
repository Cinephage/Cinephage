<script lang="ts" module>
	export type RankedListItem = {
		title: string;
		/** Library detail page; the title links there when set. */
		href: string | null;
	};
</script>

<script lang="ts" generics="Item extends RankedListItem">
	import * as m from '#lib/paraglide/messages.js';
	import { fromAction } from 'svelte/attachments';
	import type { Component, Snippet } from 'svelte';
	import { SvelteSet } from 'svelte/reactivity';
	import { ChevronDown } from '@lucide/svelte';
	import { resolvePath } from '#lib/utils/routing.js';

	interface Props {
		title: string;
		icon: Component<{ class?: string }>;
		iconClass?: string;
		items: Item[];
		/** Secondary line under the title (plays, codec, ...). */
		detail: (item: Item) => string;
		/** Right-hand value (resolution badge, size, ...). */
		aside: (item: Item) => string;
		asideBadge?: boolean;
		empty?: Snippet;
	}

	let {
		title,
		icon: Icon,
		iconClass = 'text-primary',
		items,
		detail,
		aside,
		asideBadge = false,
		empty
	}: Props = $props();

	// Long titles are truncated so rows stay aligned. Whether a title is
	// actually clipped can only be measured in the DOM, so the expand toggle
	// only appears on rows that are cut off.
	const expanded = new SvelteSet<number>();
	const truncated = new SvelteSet<number>();

	function toggle(index: number): void {
		if (expanded.has(index)) expanded.delete(index);
		else expanded.add(index);
	}

	function watchTruncation(
		node: HTMLElement,
		params: { expanded: boolean; onChange: (truncated: boolean) => void }
	) {
		function measure() {
			// A wrapped (expanded) title never overflows; keep the last state
			// measured while it was collapsed.
			if (params.expanded) return;
			params.onChange(node.scrollWidth > node.clientWidth + 1);
		}
		const resizeObserver = new ResizeObserver(measure);
		resizeObserver.observe(node);
		requestAnimationFrame(measure);
		return {
			update(newParams: typeof params) {
				params = newParams;
				measure();
			},
			destroy() {
				resizeObserver.disconnect();
			}
		};
	}
</script>

<div class="card h-full min-w-0 bg-base-200">
	<div class="flex items-center gap-2 border-b border-base-300 p-3">
		<Icon class="h-4 w-4 {iconClass}" />
		<h3 class="text-sm font-semibold text-base-content/70">{title}</h3>
	</div>
	{#if items.length > 0}
		<div class="divide-y divide-base-300">
			{#each items as item, i (i)}
				{const isExpanded = $derived(expanded.has(i))}
				<div class="flex items-center gap-3 p-2.5">
					<span class="w-5 shrink-0 text-center text-sm font-bold text-base-content/60">
						{i + 1}
					</span>
					<div class="min-w-0 flex-1">
						<div class="flex items-center gap-1">
							<div
								{@attach fromAction(watchTruncation, () => ({
									expanded: isExpanded,
									onChange: (t) => {
										if (t) truncated.add(i);
										else truncated.delete(i);
									}
								}))}
								class="min-w-0 flex-1 text-sm font-medium text-base-content {isExpanded
									? 'wrap-break-word'
									: 'truncate'}"
								title={item.title}
							>
								{#if item.href}
									<a href={resolvePath(item.href)} class="hover:underline">{item.title}</a>
								{:else}
									{item.title}
								{/if}
							</div>
							{#if truncated.has(i) || isExpanded}
								<button
									type="button"
									class="btn btn-square shrink-0 btn-ghost btn-xs"
									onclick={() => toggle(i)}
									aria-expanded={isExpanded}
									aria-label={isExpanded ? m.storage_collapseTitle() : m.storage_showFullTitle()}
								>
									<ChevronDown
										class="h-3 w-3 text-base-content/60 transition-transform {isExpanded
											? 'rotate-180'
											: ''}"
									/>
								</button>
							{/if}
						</div>
						<div class="text-xs text-base-content/60">{detail(item)}</div>
					</div>
					{#if asideBadge}
						<span class="badge shrink-0 badge-ghost badge-sm">{aside(item)}</span>
					{:else}
						<span class="shrink-0 text-sm font-medium text-base-content">{aside(item)}</span>
					{/if}
				</div>
			{/each}
		</div>
	{:else if empty}
		{@render empty()}
	{/if}
</div>
