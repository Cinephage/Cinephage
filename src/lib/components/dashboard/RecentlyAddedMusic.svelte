<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import { EighthNotes } from '@lucide/svelte';
	import {
		POSTER_CORNER,
		POSTER_TAG,
		POSTER_TAG_TEXT,
		POSTER_TONE
	} from '#lib/components/ui/poster-tags.js';
	import AlbumCover from '#lib/components/music/AlbumCover.svelte';
	import Skeleton from '#lib/components/ui/Skeleton.svelte';
	import { resolve } from '$app/paths';
	import type { RecentlyAddedAlbum } from '#lib/types/dashboard.js';

	interface Props {
		albums: RecentlyAddedAlbum[];
		isLoading: boolean;
	}

	let { albums, isLoading }: Props = $props();
</script>

{#if isLoading}
	<div class="card bg-base-200">
		<div class="card-body">
			<div class="flex items-center justify-between">
				<h2 class="card-title">
					<EighthNotes class="h-5 w-5" />
					{m.dashboard_recentMusic_title()}
				</h2>
				<Skeleton variant="text" class="h-8 w-20" />
			</div>
			<div class="grid grid-cols-3 gap-2 sm:grid-cols-4 sm:gap-3 md:grid-cols-5 lg:grid-cols-6">
				{#each Array.from({ length: 6 }, (_, index) => index) as index (index)}
					<div class="aspect-square overflow-hidden rounded-lg">
						<Skeleton class="h-full w-full" />
					</div>
				{/each}
			</div>
		</div>
	</div>
{:else if albums.length > 0}
	<div class="card bg-base-200">
		<div class="card-body">
			<div class="flex items-center justify-between">
				<h2 class="card-title">
					<EighthNotes class="h-5 w-5" />
					{m.dashboard_recentMusic_title()}
				</h2>

				<a href={resolve('library/music')} class="btn btn-ghost btn-sm">
					{m.dashboard_recentMovies_viewAll()}
				</a>
			</div>
			<div class="grid grid-cols-3 gap-2 sm:grid-cols-4 sm:gap-3 md:grid-cols-5 lg:grid-cols-6">
				{#each albums as album (album.id)}
					<a
						href={resolve(`library/music/${album.id}`)}
						class="group relative aspect-square overflow-hidden rounded-lg"
					>
						<AlbumCover
							albumId={album.id}
							hasCover={album.hasCover}
							alt={album.title}
							iconClass="h-10 w-10 text-base-content/25"
						/>
						<div
							class="absolute inset-0 bg-linear-to-t from-black/80 via-transparent to-transparent opacity-0 transition-opacity group-hover:opacity-100"
						>
							<div class="absolute right-0 bottom-0 left-0 p-2">
								<p class="truncate text-xs font-medium text-white">{album.title}</p>
								<p class="truncate text-xs text-white/70">{album.artistName}</p>
								{#if album.trackCount}
									<p class="text-xs text-white/70">
										{m.dashboard_recentMusic_tracks({
											fileCount: album.trackCount - album.missingTrackCount,
											totalCount: album.trackCount
										})}
									</p>
								{/if}
							</div>
						</div>
						{#if album.monitored && album.missingTrackCount > 0}
							<div class={POSTER_CORNER.topRight}>
								<span class="{POSTER_TAG} {POSTER_TONE.warning}">
									<span class={POSTER_TAG_TEXT}>
										{m.dashboard_recentTvShows_missingCount({ count: album.missingTrackCount })}
									</span>
								</span>
							</div>
						{/if}
					</a>
				{/each}
			</div>
		</div>
	</div>
{/if}
