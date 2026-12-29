<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import { Clapperboard } from '@lucide/svelte';
	import TmdbImage from '#lib/components/tmdb/TmdbImage.svelte';
	import { resolve } from '$app/paths';
	import type { RecentlyAddedMovie } from '#lib/types/dashboard.js';
	import MediaShelf from './MediaShelf.svelte';

	interface Props {
		movies: RecentlyAddedMovie[];
		isLoading: boolean;
	}

	let { movies, isLoading }: Props = $props();
</script>

<MediaShelf
	title={m.dashboard_recentMovies_title()}
	icon={Clapperboard}
	href={resolve('library/movies')}
	viewAll={m.dashboard_recentMovies_viewAll()}
	items={movies}
	{isLoading}
	describe={(movie) => ({
		href: resolve(`library/movie/${movie.id}`),
		title: movie.title,
		detail: movie.year ? String(movie.year) : '',
		tag:
			!movie.hasFile && movie.monitored
				? movie.isReleased
					? { text: m.common_missing(), tone: 'warning' }
					: { text: m.common_unreleased(), tone: 'secondary' }
				: undefined
	})}
>
	{#snippet art(movie)}
		<TmdbImage
			path={movie.posterPath}
			alt={movie.title}
			size="w185"
			class="h-full w-full object-cover transition-transform group-hover:scale-105"
		/>
	{/snippet}
</MediaShelf>
