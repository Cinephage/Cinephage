<script lang="ts">
	import TitleScene from '#lib/components/scene/TitleScene.svelte';
	import { withBase } from '#lib/paths.js';
	import { invalidateAll } from '$app/navigation';
	import { SvelteURLSearchParams } from 'svelte/reactivity';
	import * as m from '#lib/paraglide/messages.js';
	import { releaseGroupCoverUrl } from '#lib/music/cover-art.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import AlbumHero from '#lib/components/music/AlbumHero.svelte';
	import AddToLibraryModal from '#lib/components/library/AddToLibraryModal.svelte';
	import RequestButton from '#lib/components/requests/RequestButton.svelte';
	import PendingRequestActions from '#lib/components/requests/PendingRequestActions.svelte';
	import TrackList from '#lib/components/music/TrackList.svelte';
	import type { AlbumHeroAlbum, TrackListTrack } from '#lib/components/music/music-card.js';

	type Track = {
		title: string;
		artistCredit?: string | null;
		discNumber: number;
		trackNumber: number | null;
		duration?: number | null;
		previewUrl?: string | null;
		explicit?: boolean | null;
		libraryTrackId?: string | null;
	};

	type Release = {
		labelName?: string | null;
		catalogNumber?: string | null;
		barcode?: string | null;
		country?: string | null;
		status?: string | null;
		year?: number | null;
		mediaCount: number;
		trackCount: number;
		duration: number;
		tracks: Track[];
	} | null;

	let {
		data
	}: {
		data: {
			group: {
				/** Null when the page came from Deezer; the id is then `deezerId`. */
				mbid: string | null;
				deezerId: number | null;
				title: string;
				primaryType?: string | null;
				secondaryTypes: string[];
				firstReleaseDate?: string | null;
				year?: number | null;
				artist: { mbid: string | null; deezerId: number | null; name: string };
				genres: string[];
			};
			release: Release;
			libraryAlbumId: string | null;
			libraryAlbumHasFile: boolean | null;
			fans: number | null;
			similarArtists: { deezerId: number; name: string; imageUrl: string | null }[];
			/** Deezer cover; null on a MusicBrainz page, which uses the archive. */
			artworkUrl: string | null;
			isAdmin: boolean;
			/** An open request for this album, for an admin to decide here. */
			pendingRequestId: string | null;
			/** What an open request for this album is filed under, found by name. */
			requestMbid: string | null;
			requestDeezerAlbumId: string | null;
		};
	} = $props();

	const group = $derived(data.group);
	const release = $derived(data.release);
	// The release group is the album. Missing edition details simply drop out of
	// the hero rather than blanking the page.
	const album = $derived<AlbumHeroAlbum>({
		id: group.mbid ?? `deezer-album-${group.deezerId ?? ''}`,
		title: group.title,
		artistName: group.artist.name,
		artistMbid: group.artist.mbid,
		year: group.year ?? release?.year ?? null,
		primaryType: group.primaryType ?? null,
		secondaryTypes: group.secondaryTypes,
		status: release?.status ?? null,
		labelName: release?.labelName ?? null,
		catalogNumber: release?.catalogNumber ?? null,
		barcode: release?.barcode ?? null,
		country: release?.country ?? null,
		mediaCount: release?.mediaCount ?? null,
		trackCount: release?.trackCount ?? null,
		duration: release?.duration ?? null,
		// Null on a catalog page: no library row means no file state to report.
		hasFile: data.libraryAlbumHasFile,
		tracks: release?.tracks.map((track) => ({ hasFile: Boolean(track.libraryTrackId) })),
		mbid: group.mbid,
		genres: group.genres,
		deezerAlbumId: typeof group.deezerId === 'number' ? String(group.deezerId) : null,
		firstReleaseDate: group.firstReleaseDate ?? null,
		fans: data.fans,
		similarArtists: data.similarArtists
	});

	/** The provider that answered this page owns the art and the artist link. */
	const coverUrl = $derived(
		data.artworkUrl ?? (group.mbid ? releaseGroupCoverUrl(group.mbid, 500) : null)
	);
	const artistHref = $derived(
		group.artist.mbid
			? `/discover/music/artist/${group.artist.mbid}`
			: typeof group.artist.deezerId === 'number'
				? `/discover/music/artist/deezer-artist-${group.artist.deezerId}`
				: null
	);

	const tracks = $derived<TrackListTrack[]>(
		(release?.tracks ?? []).map((track, index) => ({
			id: `${track.discNumber}-${track.trackNumber ?? index}-${track.title}`,
			title: track.title,
			artistCredit: track.artistCredit ?? null,
			discNumber: track.discNumber,
			trackNumber: track.trackNumber,
			duration: track.duration ?? null,
			hasFile: null,
			previewUrl: track.previewUrl ?? null,
			libraryTrackId: track.libraryTrackId ?? null,
			explicit: track.explicit ?? null
		}))
	);

	let busy = $state(false);
	let addOpen = $state(false);
	let addMbid = $state<string | null>(null);
	let addDeezerAlbumId = $state<string | null>(null);

	/**
	 * A Deezer page with no MusicBrainz id still knows its own Deezer id - add
	 * through that directly rather than spending a rate-gated MusicBrainz text
	 * search to re-derive an id already in hand. Only a page with neither
	 * (should not happen: every page here came from one provider or the other)
	 * falls back to searching MusicBrainz by title.
	 */
	async function resolveMbid(): Promise<string | null> {
		const params = new SvelteURLSearchParams({ type: 'album', album: group.title });
		if (group.artist.name) params.set('artist', group.artist.name);
		const body = await fetch(withBase(`/api/music/search?${params}`)).then((r) => r.json());
		const hit = (body.results ?? [])[0] as { mbid?: string } | undefined;
		return hit?.mbid ?? null;
	}

	/** AddToLibraryModal needs an id synchronously, so resolve before opening. */
	async function openAdd() {
		if (busy) return;
		busy = true;
		addMbid = null;
		addDeezerAlbumId = null;
		try {
			if (group.mbid) {
				addMbid = group.mbid;
				addOpen = true;
				return;
			}
			if (typeof group.deezerId === 'number') {
				addDeezerAlbumId = String(group.deezerId);
				addOpen = true;
				return;
			}

			const mbid = await resolveMbid();
			if (!mbid) {
				toasts.error(m.music_addFailed());
				return;
			}
			addMbid = mbid;
			addOpen = true;
		} catch (err) {
			toasts.error(err instanceof Error ? err.message : m.music_addFailed());
		} finally {
			busy = false;
		}
	}

	async function handleAdded() {
		await invalidateAll();
	}

	function goBack(e: MouseEvent) {
		e.preventDefault();
		if (window.history.length > 1) window.history.back();
		else window.location.href = withBase('/discover?type=music');
	}
</script>

<svelte:head><title>{group.title} · Cinephage</title></svelte:head>

<TitleScene covers={[coverUrl]} />

<div class="relative w-full px-4 pt-4 pb-20 md:px-6 lg:px-8">
	<AlbumHero
		{album}
		{coverUrl}
		{artistHref}
		backHref="/discover?type=music"
		backLabel={null}
		onBack={goBack}
		readOnly
		libraryHref={data.libraryAlbumId ? `/library/music/${data.libraryAlbumId}` : null}
		onAddToLibrary={!data.libraryAlbumId && data.isAdmin ? openAdd : null}
		addToLibraryBusy={busy}
	/>

	{#if data.pendingRequestId}
		<PendingRequestActions requestId={data.pendingRequestId} />
	{/if}

	<!-- With the album in the library only an own request shows, with its state. -->
	{#if !data.isAdmin}
		<div class="mt-3 flex justify-end">
			<RequestButton
				mediaType="music"
				mbid={group.mbid ?? data.requestMbid ?? undefined}
				deezerAlbumId={data.requestDeezerAlbumId ??
					(typeof group.deezerId === 'number' ? String(group.deezerId) : undefined)}
				title={group.title}
				year={album.year}
				{coverUrl}
				requestable={data.libraryAlbumId ? false : undefined}
			/>
		</div>
	{/if}

	{#if tracks.length > 0}
		<div class="mt-5">
			<TrackList {tracks} artistName={group.artist.name} showFileState={false} />
		</div>
	{:else}
		<div
			class="mt-5 rounded-xl border border-dashed border-base-content/15 px-6 py-12 text-center text-sm text-base-content/60"
		>
			{m.music_noTracks()}
		</div>
	{/if}

	<AddToLibraryModal
		open={addOpen}
		mediaType="music"
		musicKind="album"
		musicReleaseGroupMbid={addMbid}
		musicDeezerAlbumId={addDeezerAlbumId}
		title={group.title}
		subtitle={group.artist.name}
		{coverUrl}
		onClose={() => (addOpen = false)}
		onSuccess={handleAdded}
	/>
</div>
