<script lang="ts">
	import { withBase } from '#lib/paths.js';
	import { Check, LoaderCircle, Plus } from '@lucide/svelte';
	import * as m from '#lib/paraglide/messages.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import { invalidateAll } from '$app/navigation';
	import { SvelteURLSearchParams } from 'svelte/reactivity';
	import LibraryMediaCard from '#lib/components/library/LibraryMediaCard.svelte';
	import AddToLibraryModal from '#lib/components/library/AddToLibraryModal.svelte';
	import { albumCardView, artistCardView } from '#lib/components/library/media-view.js';
	import { POSTER_ICON, POSTER_TONE } from '#lib/components/ui/poster-tags.js';
	import { formatCompactNumber } from '#lib/utils/format.js';
	import type { MusicRowItem } from './music-row-item.js';

	let { item, onAdded }: { item: MusicRowItem; onAdded?: () => void } = $props();

	type AddState = 'idle' | 'added' | 'exists' | 'missing' | 'failed';

	let busy = $state(false);
	let confirmOpen = $state(false);
	let addMbid = $state<string | null>(null);
	// Not named `state`: it collides with svelte-check's generated component
	// scope and breaks the TS transform for the whole file.
	let addState = $state<AddState>('idle');

	const title = $derived(item.title ?? '');
	const done = $derived(addState === 'added' || addState === 'exists');
	const isArtist = $derived(item.musicKind === 'artist');
	const isSong = $derived(item.musicKind === 'song');
	/** A song opens and adds its album - that is the unit acquisition acts on. */
	const albumLabel = $derived(isSong ? (item.album_title ?? item.title ?? '') : title);

	// A row links to the page its provider can render: a MusicBrainz id opens the
	// canonical page, a Deezer row opens the provider-backed one. There is no
	// resolver hop any more - that used to cost a rate-gated lookup per click
	// before anything painted (2.8 s for an album, 3.4 s for an artist).
	const target = $derived.by(() => {
		if (item.mbid) {
			return isArtist ? `/discover/music/artist/${item.mbid}` : `/discover/music/${item.mbid}`;
		}
		const deezerId = isSong ? item.deezerAlbumId : item.deezerId;
		if (typeof deezerId === 'number') {
			return isArtist
				? `/discover/music/artist/deezer-artist-${deezerId}`
				: `/discover/music/deezer-album-${deezerId}`;
		}
		return null;
	});

	/** The same tile the library uses - music's grid is a grid, not a row list. */
	const href = $derived(target ?? '/discover?type=music');

	/** Fan count is the closest thing Deezer has to a rating - the movie/TV cards' corner fact. */
	const popularityTag = $derived(
		item.popularity ? m.music_fansCount({ count: formatCompactNumber(item.popularity) }) : null
	);

	const view = $derived(
		isArtist
			? artistCardView(
					{
						id: item.id,
						name: title,
						albumCount: item.albumCount ?? 0,
						inLibraryCount: 0,
						monitored: null,
						mbid: item.mbid ?? null
					},
					{
						artUrl: item.image_url ?? null,
						href,
						hideState: true,
						hideMonitored: true,
						tag: popularityTag,
						unknownAlbumCount: item.albumCount == null
					}
				)
			: albumCardView(
					{
						id: item.id,
						title,
						artistName: item.subtitle ?? '',
						year: item.year ?? null,
						primaryType: null,
						hasFile: false,
						monitored: null,
						mbid: item.mbid ?? null
					},
					{
						artUrl: item.image_url ?? null,
						href,
						hideState: true,
						hideMonitored: true,
						label: isSong ? m.music_tabSong() : undefined,
						tag: popularityTag
					}
				)
	);

	/** Thrown instead of returning null, so a MusicBrainz hiccup reads
	 *  differently from "no match found" - the add button otherwise fails
	 *  silently whenever the shared MusicBrainz API is busy or throttled. */
	class ResolveError extends Error {}

	async function resolveTarget(): Promise<string | null> {
		// An artist row resolves as an artist; albums and songs resolve through
		// the album - a song's own title is not a release group.
		const params = isArtist
			? new SvelteURLSearchParams({ type: 'artist', q: title })
			: new SvelteURLSearchParams({ type: 'album' });
		if (!isArtist) {
			if (item.subtitle) params.set('artist', item.subtitle);
			if (albumLabel) params.set('album', albumLabel);
		}
		const response = await fetch(withBase(`/api/music/search?${params}`));
		const search = await response.json();
		if (!response.ok) throw new ResolveError(search.error ?? m.music_searchFailed());
		const hit = (search.results ?? [])[0] as { mbid?: string } | undefined;
		return hit?.mbid ?? null;
	}

	/**
	 * Quick add without leaving the grid: the plus opens the same profile
	 * choice every other add surface has, then resolves the release group and
	 * adds the top hit.
	 */
	async function openConfirm(event: MouseEvent) {
		event.preventDefault();
		event.stopPropagation();
		if (busy || done || isArtist) return;
		busy = true;
		addState = 'idle';
		try {
			const mbid = await resolveTarget();
			if (!mbid) {
				addState = 'missing';
				toasts.error(m.music_noAlbumForSong());
				return;
			}
			addMbid = mbid;
			confirmOpen = true;
		} catch (err) {
			addState = 'failed';
			toasts.error(err instanceof Error ? err.message : m.music_searchFailed());
		} finally {
			busy = false;
		}
	}

	async function handleAdded() {
		addState = 'added';
		await invalidateAll();
		onAdded?.();
	}
</script>

<LibraryMediaCard {view} quickAdd={isArtist ? undefined : quickAdd} />

{#snippet quickAdd()}
	{#if done}
		<div class="{POSTER_ICON} {POSTER_TONE.success}" title={m.music_inLibrary()}>
			<Check class="size-3" strokeWidth={3} />
		</div>
	{:else}
		<button
			type="button"
			class="pointer-events-none hidden h-8 w-8 items-center justify-center rounded-full bg-primary text-primary-content opacity-0 shadow-lg transition-all group-hover:pointer-events-auto group-hover:opacity-100 hover:scale-110 focus-visible:pointer-events-auto focus-visible:opacity-100 active:scale-95 md:flex"
			title={m.music_addAlbum()}
			aria-label={m.music_addAlbum()}
			onclick={openConfirm}
			disabled={busy}
		>
			{#if busy}
				<LoaderCircle class="h-4 w-4 animate-spin" />
			{:else}
				<Plus class="h-5 w-5 cursor-pointer" strokeWidth={2.5} />
			{/if}
		</button>
	{/if}
{/snippet}

<AddToLibraryModal
	open={confirmOpen}
	mediaType="music"
	musicKind="album"
	musicReleaseGroupMbid={addMbid}
	title={albumLabel}
	subtitle={item.subtitle ?? null}
	coverUrl={item.image_url ?? null}
	onClose={() => (confirmOpen = false)}
	onSuccess={handleAdded}
/>
