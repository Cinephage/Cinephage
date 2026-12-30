<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import { Tv } from '@lucide/svelte';
	import TmdbImage from '#lib/components/tmdb/TmdbImage.svelte';
	import { resolve } from '$app/paths';
	import type { RecentlyAddedSeries } from '#lib/types/dashboard.js';
	import MediaShelf from './MediaShelf.svelte';

	interface Props {
		series: RecentlyAddedSeries[];
		isLoading: boolean;
	}

	let { series, isLoading }: Props = $props();
</script>

<MediaShelf
	title={m.dashboard_recentTvShows_title()}
	icon={Tv}
	href={resolve('library/tv')}
	viewAll={m.dashboard_recentTvShows_viewAll()}
	items={series}
	{isLoading}
	describe={(show) => ({
		href: resolve(`library/tv/${show.id}`),
		title: show.title,
		detail: m.dashboard_recentTvShows_episodes({
			fileCount: show.episodeFileCount ?? 0,
			totalCount: show.episodeCount ?? 0
		}),
		tag:
			(show.airedMissingCount ?? 0) > 0
				? {
						text: m.dashboard_recentTvShows_missingCount({ count: show.airedMissingCount }),
						tone: 'warning'
					}
				: undefined
	})}
>
	{#snippet art(show)}
		<TmdbImage
			path={show.posterPath}
			alt={show.title}
			size="w185"
			class="h-full w-full object-cover transition-transform group-hover:scale-105"
		/>
	{/snippet}
</MediaShelf>
