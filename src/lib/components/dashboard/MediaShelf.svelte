<script lang="ts" generics="Item extends { id: string }">
	import type { Snippet } from 'svelte';
	import type { Clapperboard } from '@lucide/svelte';
	import {
		POSTER_CORNER,
		POSTER_TAG,
		POSTER_TAG_TEXT,
		POSTER_TONE,
		type PosterTone
	} from '#lib/components/ui/poster-tags.js';
	import Skeleton from '#lib/components/ui/Skeleton.svelte';

	interface Props {
		title: string;
		icon: typeof Clapperboard;
		href: string;
		viewAll: string;
		items: Item[];
		isLoading: boolean;
		/** Album covers are square, posters are 2:3. */
		square?: boolean;
		describe: (item: Item) => {
			href: string;
			title: string;
			detail: string;
			tag?: { text: string; tone: PosterTone };
		};
		art: Snippet<[Item]>;
	}

	let {
		title,
		icon: Icon,
		href,
		viewAll,
		items,
		isLoading,
		square = false,
		describe,
		art
	}: Props = $props();

	const shape = $derived(square ? 'aspect-square' : 'aspect-2/3');
</script>

{#if isLoading || items.length > 0}
	<section class="@container">
		<div class="mb-2 flex items-center justify-between gap-2">
			<h2 class="flex items-center gap-2 text-lg font-semibold">
				<Icon class="h-5 w-5 shrink-0" />
				{title}
			</h2>
			<a {href} class="btn -mr-3 btn-ghost btn-sm">{viewAll}</a>
		</div>
		<!-- One row that scrolls sideways where it is narrow (a phone, the side column). -->
		<div
			class="flex snap-x gap-3 overflow-x-auto pb-1 @xl:grid @xl:grid-cols-6 @xl:overflow-visible"
		>
			{#if isLoading}
				{#each { length: 6 }, index (index)}
					<div class="w-28 shrink-0 @xl:w-auto">
						<Skeleton class="{shape} w-full rounded-lg" />
						<Skeleton variant="text" class="mt-2 w-3/4" />
						<Skeleton variant="text" class="mt-1 w-1/2" />
					</div>
				{/each}
			{:else}
				{#each items as item (item.id)}
					{const card = $derived(describe(item))}
					<a href={card.href} class="group w-28 shrink-0 snap-start @xl:w-auto" title={card.title}>
						<div class="relative overflow-hidden rounded-lg {shape}">
							{@render art(item)}
							{#if card.tag}
								<div class={POSTER_CORNER.topRight}>
									<span class="{POSTER_TAG} {POSTER_TONE[card.tag.tone]}">
										<span class={POSTER_TAG_TEXT}>{card.tag.text}</span>
									</span>
								</div>
							{/if}
						</div>
						<p class="mt-2 truncate text-sm font-medium group-hover:underline">{card.title}</p>
						<p class="truncate text-xs text-base-content/70">{card.detail}</p>
					</a>
				{/each}
			{/if}
		</div>
	</section>
{/if}
