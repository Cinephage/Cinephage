<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import { Calendar } from '@lucide/svelte';
	import TmdbImage from '#lib/components/tmdb/TmdbImage.svelte';
	import Skeleton from '#lib/components/ui/Skeleton.svelte';
	import { resolve } from '$app/paths';
	import { formatDisplayDateShort } from '#lib/utils/format.js';
	import type { MissingEpisode } from '#lib/types/dashboard.js';

	interface Props {
		episodes: MissingEpisode[];
		isLoading: boolean;
	}

	let { episodes, isLoading }: Props = $props();

	const code = (episode: MissingEpisode) =>
		`S${String(episode.seasonNumber).padStart(2, '0')}E${String(episode.episodeNumber).padStart(2, '0')}`;
</script>

{#if isLoading || episodes.length > 0}
	<section class="rounded-box bg-base-200 px-5 py-4">
		<h2 class="flex min-h-8 items-center gap-2 text-lg font-semibold">
			<Calendar class="h-5 w-5 shrink-0" />
			{m.dashboard_missingEpisodes_title()}
		</h2>
		<ul class="mt-2 space-y-1">
			{#if isLoading}
				{#each { length: 5 }, index (index)}
					<li class="flex items-center gap-3 py-1.5">
						<Skeleton variant="rect" class="h-12 w-8 shrink-0" />
						<div class="min-w-0 flex-1">
							<Skeleton variant="text" class="mb-1 w-32" />
							<Skeleton variant="text" class="w-24" />
						</div>
						<Skeleton variant="text" class="w-16" />
					</li>
				{/each}
			{:else}
				{#each episodes.slice(0, 5) as episode (episode.id)}
					<li>
						<a
							href={resolve(`library/tv/${episode.seriesId}`)}
							class="-mx-2 flex items-center gap-3 rounded-lg px-2 py-1.5 transition-colors hover:bg-base-300"
						>
							<div class="h-12 w-8 shrink-0 overflow-hidden rounded bg-base-300">
								{#if episode.series?.posterPath}
									<TmdbImage
										path={episode.series.posterPath}
										alt=""
										size="w92"
										class="h-full w-full object-cover"
									/>
								{/if}
							</div>
							<div class="min-w-0 flex-1">
								<p class="font-medium wrap-break-word">
									{episode.series?.title || m.dashboard_missingEpisodes_unknownSeries()}
								</p>
								<p class="text-sm wrap-break-word text-base-content/70">
									{code(episode)}{episode.title ? ` - ${episode.title}` : ''}
								</p>
							</div>
							<span class="shrink-0 text-sm text-base-content/70 tabular-nums">
								{formatDisplayDateShort(episode.airDate)}
							</span>
						</a>
					</li>
				{/each}
			{/if}
		</ul>
	</section>
{/if}
