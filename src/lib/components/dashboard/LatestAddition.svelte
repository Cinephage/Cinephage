<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import { resolve } from '$app/paths';
	import { SceneBackdrop, SceneTitle } from '#lib/components/scene/index.js';
	import Skeleton from '#lib/components/ui/Skeleton.svelte';
	import type { LatestTitle } from './latest-addition.js';

	interface Props {
		title: LatestTitle | null;
		isLoading: boolean;
		/** The home page shows the picture behind itself; on a phone it stays in the card. */
		bleed: boolean;
	}

	let { title, isLoading, bleed }: Props = $props();

	const facts = $derived(
		title
			? [
					title.year,
					title.runtime ? `${Math.floor(title.runtime / 60)}h ${title.runtime % 60}m` : null,
					title.genres.slice(0, 3).join(', ')
				].filter(Boolean)
			: []
	);
</script>

{#if title || isLoading}
	<section
		class={[
			'relative overflow-hidden rounded-box bg-base-200 px-5 pt-[40vw] pb-5 md:p-8',
			{ 'md:overflow-visible md:rounded-none md:bg-transparent md:px-0 md:pt-10 md:pb-4': bleed }
		]}
	>
		{#if title}
			<SceneBackdrop
				path={title.backdropPath}
				variant="card"
				class={bleed ? 'md:hidden' : undefined}
			/>
			<div class="relative max-w-xl">
				<p class="mb-1 text-base-content/80">{m.dashboard_latest_title()}</p>
				<SceneTitle tag="h2" title={title.title} />
				<p class="mt-2 text-base-content/80">{facts.join(' • ')}</p>
				<a
					href={resolve(
						title.kind === 'movie' ? `library/movie/${title.id}` : `library/tv/${title.id}`
					)}
					class="btn mt-5 btn-primary"
				>
					{m.action_view()}
					<span class="sr-only">{title.title}</span>
				</a>
			</div>
		{:else}
			<Skeleton variant="text" class="w-32" />
			<Skeleton class="mt-3 h-20 w-full max-w-md" />
			<Skeleton variant="text" class="mt-4 w-64 max-w-full" />
			<Skeleton class="mt-5 h-10 w-20" />
		{/if}
	</section>
{/if}
