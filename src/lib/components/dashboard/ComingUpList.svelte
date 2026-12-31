<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import { Calendar, Clapperboard, Tv, ArrowRight } from '@lucide/svelte';
	import TmdbImage from '#lib/components/tmdb/TmdbImage.svelte';
	import Skeleton from '#lib/components/ui/Skeleton.svelte';
	import { resolvePath } from '#lib/utils/routing.js';
	import { formatDisplayDate, todayDateString } from '#lib/utils/format.js';
	import type { UpcomingItem } from '#lib/types/dashboard.js';

	interface Props {
		items: UpcomingItem[];
		isLoading: boolean;
	}

	let { items, isLoading }: Props = $props();

	const days = $derived.by(() => {
		const groups: { date: string; items: UpcomingItem[] }[] = [];
		for (const item of items) {
			const date = item.date.slice(0, 10);
			const last = groups.at(-1);
			if (last?.date === date) last.items.push(item);
			else groups.push({ date, items: [item] });
		}
		return groups;
	});

	function dayLabel(date: string): string {
		if (date === todayDateString()) return m.calendar_today();
		// Without a time the date is read as UTC, the day before west of Greenwich.
		return formatDisplayDate(`${date}T00:00:00`, { weekday: 'long', year: undefined });
	}

	function itemHref(item: UpcomingItem): string | undefined {
		const kind = item.type === 'movie' ? 'movie' : 'tv';
		const id = item.type === 'movie' ? item.movieId : item.seriesId;
		if (id) return resolvePath(`/library/${kind}/${id}`);
		return item.tmdbId ? resolvePath(`/discover/${kind}/${item.tmdbId}`) : undefined;
	}

	const itemKey = (item: UpcomingItem) =>
		`${item.type}:${item.episodeId ?? item.movieId ?? item.tmdbId ?? `${item.date}-${item.title}`}`;
</script>

{#if isLoading || items.length > 0}
	<section class="rounded-box bg-base-200 px-5 py-4">
		<div class="flex items-center justify-between gap-2">
			<h2 class="flex items-center gap-2 text-lg font-semibold">
				<Calendar class="h-5 w-5 shrink-0" />
				{m.calendar_comingUp()}
			</h2>
			<a href={resolvePath('/calendar')} class="btn -mr-3 gap-1 btn-ghost btn-sm">
				{m.calendar_viewAll()}
				<ArrowRight class="h-3.5 w-3.5" />
			</a>
		</div>
		{#if isLoading}
			{#each { length: 5 }, index (index)}
				<div class="flex items-center gap-3 py-2">
					<Skeleton variant="rect" class="h-12 w-8 shrink-0" />
					<div class="min-w-0 flex-1">
						<Skeleton variant="text" class="mb-1 w-32" />
						<Skeleton variant="text" class="w-24" />
					</div>
				</div>
			{/each}
		{:else}
			{#each days as day (day.date)}
				<h3
					class={[
						'mt-3 mb-1 text-sm font-semibold first-letter:uppercase',
						{ 'text-base-content/70': day.date !== todayDateString() }
					]}
				>
					{dayLabel(day.date)}
				</h3>
				<ul class="space-y-1">
					{#each day.items as item (itemKey(item))}
						<li>
							<a
								href={itemHref(item)}
								class="-mx-2 flex items-center gap-3 rounded-lg px-2 py-1.5 transition-colors hover:bg-base-300"
							>
								<div
									class="flex h-12 w-8 shrink-0 items-center justify-center overflow-hidden rounded bg-base-300"
								>
									{#if item.posterPath}
										<TmdbImage
											path={item.posterPath}
											alt=""
											size="w92"
											class="h-full w-full object-cover"
										/>
									{/if}
								</div>
								<div class="min-w-0 flex-1">
									<p class="font-medium wrap-break-word">{item.title}</p>
									{#if item.subtitle}
										<p class="text-sm wrap-break-word text-base-content/70">{item.subtitle}</p>
									{/if}
								</div>
								<span class="flex shrink-0 items-center gap-1.5 text-xs text-base-content/70">
									{#if item.type === 'movie'}
										<Clapperboard class="h-3.5 w-3.5 text-primary" />
										{m.common_movie()}
									{:else}
										<Tv class="h-3.5 w-3.5 text-secondary" />
										{m.common_episode()}
									{/if}
								</span>
							</a>
						</li>
					{/each}
				</ul>
			{/each}
		{/if}
	</section>
{/if}
