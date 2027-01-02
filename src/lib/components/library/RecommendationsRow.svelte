<!--
	TMDB's recommendations for a title in the library. Fetched after the page has
	rendered: looking up library status and release dates would delay it.
-->
<script lang="ts">
	import SectionRow from '#lib/components/discover/SectionRow.svelte';
	import { posterAtRest } from '#lib/components/scene/poster-transition.js';
	import { getTmdb } from '#lib/api/discover.js';
	import * as m from '#lib/paraglide/messages.js';
	import type { TmdbMediaItem } from '#lib/types/tmdb.js';

	let { mediaType, tmdbId }: { mediaType: 'movie' | 'tv'; tmdbId: number } = $props();

	const endpoint = $derived(`${mediaType}/${tmdbId}/recommendations`);
	let loaded = $state.raw<{ endpoint: string; items: TmdbMediaItem[] }>();

	$effect(() => {
		const requested = endpoint;
		getTmdb(requested)
			.then(async (data) => {
				await posterAtRest();
				loaded = { endpoint: requested, items: (data.results ?? []) as TmdbMediaItem[] };
			})
			// The row is an extra: without TMDB the page does without it.
			.catch(() => {});
	});
</script>

<!-- Not the row of the previous title, also when an older answer arrives late -->
{#if loaded?.endpoint === endpoint && loaded.items.length > 0}
	{#key endpoint}
		<SectionRow
			onPlainPage
			title={mediaType === 'movie'
				? m.discover_movie_recommendations()
				: m.discover_tv_recommendations()}
			items={loaded.items}
			{endpoint}
		/>
	{/key}
{/if}
