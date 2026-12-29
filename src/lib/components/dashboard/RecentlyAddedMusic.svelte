<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import { EighthNotes } from '@lucide/svelte';
	import AlbumCover from '#lib/components/music/AlbumCover.svelte';
	import { resolve } from '$app/paths';
	import type { RecentlyAddedAlbum } from '#lib/types/dashboard.js';
	import MediaShelf from './MediaShelf.svelte';

	interface Props {
		albums: RecentlyAddedAlbum[];
		isLoading: boolean;
	}

	let { albums, isLoading }: Props = $props();

	function detail(album: RecentlyAddedAlbum): string {
		if (!album.trackCount) return album.artistName;
		const tracks = m.dashboard_recentMusic_tracks({
			fileCount: album.trackCount - album.missingTrackCount,
			totalCount: album.trackCount
		});
		return `${album.artistName} · ${tracks}`;
	}
</script>

<MediaShelf
	title={m.dashboard_recentMusic_title()}
	icon={EighthNotes}
	href={resolve('library/music')}
	viewAll={m.dashboard_recentMovies_viewAll()}
	items={albums}
	{isLoading}
	square
	describe={(album) => ({
		href: resolve(`library/music/${album.id}`),
		title: album.title,
		detail: detail(album),
		tag:
			album.monitored && album.missingTrackCount > 0
				? {
						text: m.dashboard_recentTvShows_missingCount({ count: album.missingTrackCount }),
						tone: 'warning'
					}
				: undefined
	})}
>
	{#snippet art(album)}
		<AlbumCover albumId={album.id} hasCover={album.hasCover} alt={album.title} />
	{/snippet}
</MediaShelf>
