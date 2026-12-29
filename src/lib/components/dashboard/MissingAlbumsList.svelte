<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import { EighthNotes } from '@lucide/svelte';
	import AlbumCover from '#lib/components/music/AlbumCover.svelte';
	import Skeleton from '#lib/components/ui/Skeleton.svelte';
	import { resolve } from '$app/paths';
	import type { MissingAlbum } from '#lib/types/dashboard.js';

	interface Props {
		albums: MissingAlbum[];
		isLoading: boolean;
	}

	let { albums, isLoading }: Props = $props();
</script>

{#if isLoading || albums.length > 0}
	<section class="rounded-box bg-base-200 px-5 py-4">
		<div class="flex min-h-8 items-center justify-between gap-2">
			<h2 class="flex items-center gap-2 text-lg font-semibold">
				<EighthNotes class="h-5 w-5 shrink-0" />
				{m.dashboard_missingAlbums_title()}
			</h2>
			<a
				href={resolve('library/music') + '?type=albums&file=missing'}
				class="btn -mr-3 btn-ghost btn-sm"
			>
				{m.dashboard_recentMovies_viewAll()}
			</a>
		</div>
		<ul class="mt-2 space-y-1">
			{#if isLoading}
				{#each { length: 5 }, index (index)}
					<li class="flex items-center gap-3 py-1.5">
						<Skeleton variant="rect" class="h-12 w-12 shrink-0" />
						<div class="min-w-0 flex-1">
							<Skeleton variant="text" class="mb-1 w-32" />
							<Skeleton variant="text" class="w-24" />
						</div>
					</li>
				{/each}
			{:else}
				{#each albums.slice(0, 5) as album (album.id)}
					<li>
						<a
							href={resolve(`library/music/${album.id}`)}
							class="-mx-2 flex items-center gap-3 rounded-lg px-2 py-1.5 transition-colors hover:bg-base-300"
						>
							<div class="h-12 w-12 shrink-0 overflow-hidden rounded bg-base-300">
								<AlbumCover
									albumId={album.id}
									hasCover={album.hasCover}
									alt=""
									placeholderTextClass="text-[0.5rem]"
								/>
							</div>
							<div class="min-w-0 flex-1">
								<p class="truncate font-medium">{album.title}</p>
								<p class="truncate text-sm text-base-content/70">
									{album.artistName}{album.year ? ` · ${album.year}` : ''}{album.trackCount
										? ` · ${m.music_tracksShort({ count: album.trackCount })}`
										: ''}
								</p>
							</div>
						</a>
					</li>
				{/each}
			{/if}
		</ul>
	</section>
{/if}
