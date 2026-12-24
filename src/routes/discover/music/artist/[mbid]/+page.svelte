<script lang="ts">
	import { withBase } from '#lib/paths.js';
	import { invalidateAll } from '$app/navigation';
	import { SvelteMap } from 'svelte/reactivity';
	import { CheckSquare, Search, X, XSquare } from '@lucide/svelte';
	import * as m from '#lib/paraglide/messages.js';
	import { releaseGroupCoverUrl } from '#lib/music/cover-art.js';
	import ArtistHero from '#lib/components/music/ArtistHero.svelte';
	import MusicRowCard from '#lib/components/discover/MusicRowCard.svelte';
	import BulkAddToLibraryModal from '#lib/components/discover/BulkAddToLibraryModal.svelte';
	import SelectionActionBar from '#lib/components/discover/SelectionActionBar.svelte';
	import type { MusicRowItem } from '#lib/components/discover/music-row-item.js';
	import {
		discoverSelectionKey,
		toDiscoverSelectionEntry,
		type DiscoverSelectionEntry
	} from '#lib/utils/discoverSelection.js';

	type ReleaseGroupRow = {
		/** Null on a Deezer discography: the row links by `deezerId` instead. */
		mbid: string | null;
		deezerId: number | null;
		title: string;
		primaryType?: string | null;
		secondaryTypes: string[];
		year?: number | null;
		artworkUrl: string | null;
		inLibrary: boolean;
	};

	type SimilarArtistRow = {
		deezerId: number;
		name: string;
		imageUrl: string | null;
	};

	let {
		data
	}: {
		data: {
			artist: {
				mbid: string | null;
				deezerId: number | null;
				name: string;
				disambiguation?: string | null;
				type?: string | null;
				country?: string | null;
				genres: string[];
			};
			releaseGroups: ReleaseGroupRow[];
			artworkUrl: string | null;
			similarArtists: SimilarArtistRow[];
			fans: number | null;
			libraryArtistId: string | null;
			/** What the library holds for this artist; null when not in it. */
			library: {
				added: string | null;
				artistType: string | null;
				country: string | null;
				genres: string[] | null;
				mbid: string | null;
				albumCount: number;
				inLibraryCount: number;
				songCount: number;
				fileStats: { count: number; sizeBytes: number; durationSeconds: number };
			} | null;
		};
	} = $props();

	const artist = $derived(data.artist);

	// A discography reads oldest-first, like every track listing in the app.
	const discography = $derived(
		[...data.releaseGroups].sort((a, b) => (a.year ?? 9999) - (b.year ?? 9999))
	);

	// Only worth a search bar once there's enough to scroll past.
	let filter = $state('');
	const filteredDiscography = $derived(
		filter.trim()
			? discography.filter((group) =>
					group.title.toLowerCase().includes(filter.trim().toLowerCase())
				)
			: discography
	);

	let addModalOpen = $state(false);
	let addModalItems = $state<DiscoverSelectionEntry[]>([]);

	// Multi-select: an alternative to "Add discography" for picking just a
	// few albums, the same selection pattern the main Discover grid uses.
	let selectMode = $state(false);
	const selection = new SvelteMap<string, DiscoverSelectionEntry>();

	function toggleSelectMode() {
		selectMode = !selectMode;
		if (!selectMode) selection.clear();
	}

	function isItemSelected(item: MusicRowItem): boolean {
		const key = discoverSelectionKey(item);
		return key ? selection.has(key) : false;
	}

	function toggleItemSelect(item: MusicRowItem): void {
		const key = discoverSelectionKey(item);
		if (!key) return;
		if (selection.has(key)) {
			selection.delete(key);
			return;
		}
		const entry = toDiscoverSelectionEntry(item);
		if (entry) selection.set(key, entry);
	}

	const allSelectableSelected = $derived.by(() => {
		const keys = discography
			.map((group) => rowItem(group))
			.filter((item) => !item.inLibrary)
			.map((item) => discoverSelectionKey(item))
			.filter((key): key is string => !!key);
		return keys.length > 0 && keys.every((key) => selection.has(key));
	});

	function handleSelectAll() {
		if (allSelectableSelected) {
			selection.clear();
			return;
		}
		for (const group of discography) {
			const item = rowItem(group);
			if (item.inLibrary) continue;
			const key = discoverSelectionKey(item);
			if (!key || selection.has(key)) continue;
			const entry = toDiscoverSelectionEntry(item);
			if (entry) selection.set(key, entry);
		}
	}

	function openSelectionAdd() {
		addModalItems = Array.from(selection.values());
		addModalOpen = true;
	}

	function handleSelectionAddSuccess() {
		selection.clear();
		selectMode = false;
		invalidateAll();
	}

	function rowKey(group: ReleaseGroupRow): string {
		return group.mbid ?? `deezer-${group.deezerId ?? group.title}`;
	}

	function rowCover(group: ReleaseGroupRow): string | null {
		if (group.artworkUrl) return group.artworkUrl;
		return group.mbid ? releaseGroupCoverUrl(group.mbid, 250) : null;
	}

	function rowItem(group: ReleaseGroupRow): MusicRowItem {
		return {
			id: rowKey(group),
			title: group.title,
			subtitle: artist.name,
			image_url: rowCover(group),
			media_type: 'music',
			musicKind: 'album',
			mbid: group.mbid,
			deezerId: group.deezerId,
			year: group.year ?? null,
			inLibrary: group.inLibrary
		};
	}

	const heroArt = $derived(data.artworkUrl ?? (discography[0] ? rowCover(discography[0]) : null));

	// Once every release this page shows is already in the library, there is
	// nothing left to add or select - the hero links to the library artist
	// instead, and the select-mode toggle has no purpose to serve.
	const allInLibrary = $derived(
		discography.length > 0 && discography.every((group) => group.inLibrary)
	);

	// "Add discography" adds exactly the albums this page shows, the same
	// Deezer-or-MBID ref each row's own quick-add uses - not a second,
	// independent MusicBrainz browse of the artist's release groups.
	const fullDiscographyItems = $derived(
		discography
			.map((group) => toDiscoverSelectionEntry(rowItem(group)))
			.filter((entry): entry is DiscoverSelectionEntry => entry !== null)
	);

	function openFullDiscographyAdd() {
		addModalItems = fullDiscographyItems;
		addModalOpen = true;
	}

	// Either provider's page borrows what it lacks from the library row, which
	// also knows the artist's MusicBrainz id when this page came from Deezer.
	const mbid = $derived(artist.mbid ?? data.library?.mbid ?? null);
	const sourceUrl = $derived(mbid ? `https://musicbrainz.org/artist/${mbid}` : null);
	const deezerUrl = $derived(
		typeof artist.deezerId === 'number' ? `https://www.deezer.com/artist/${artist.deezerId}` : null
	);

	function goBack(e: MouseEvent) {
		e.preventDefault();
		if (window.history.length > 1) window.history.back();
		else window.location.href = withBase('/discover?type=music');
	}
</script>

<svelte:head><title>{artist.name} · Cinephage</title></svelte:head>

<div class="w-full px-4 pt-4 pb-20 md:px-6 lg:px-8">
	<ArtistHero
		artist={{
			...artist,
			artistType: artist.type ?? data.library?.artistType ?? null,
			country: artist.country ?? data.library?.country ?? null,
			genres: artist.genres.length > 0 ? artist.genres : (data.library?.genres ?? []),
			added: data.library?.added ?? null,
			monitored: null,
			fans: data.fans
		}}
		imageUrl={heroArt}
		albumCount={data.library?.albumCount ?? discography.length}
		inLibraryCount={data.library?.inLibraryCount ??
			discography.filter((group) => group.inLibrary).length}
		listedReleases={!data.library}
		backHref="/discover?type=music"
		backLabel={m.nav_music()}
		onBack={goBack}
		{sourceUrl}
		{deezerUrl}
		songCount={data.library?.songCount ?? 0}
		fileStats={data.library?.fileStats ?? null}
		readOnly
		libraryHref={allInLibrary && data.libraryArtistId
			? `/library/music/artist/${data.libraryArtistId}`
			: null}
		onAddToLibrary={allInLibrary ? null : openFullDiscographyAdd}
		similarArtists={data.similarArtists}
	/>

	<div class="mt-6">
		<div class="mb-3 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
			<div class="flex items-center gap-3">
				<h2 class="text-sm font-semibold tracking-wide text-base-content/50 uppercase">
					{m.music_discography()}
				</h2>
			</div>
			<div class="flex items-center gap-2">
				{#if discography.length > 5}
					<div class="group relative w-full max-w-xs">
						<Search
							class="pointer-events-none absolute top-1/2 left-3.5 z-1 h-4 w-4 -translate-y-1/2 text-base-content/40 transition-colors group-focus-within:text-primary"
						/>
						<input
							type="text"
							class="input w-full rounded-full border-base-content/20 bg-base-200/60 pr-9 pl-10 transition-all duration-200 input-sm placeholder:text-base-content/40 hover:bg-base-200 focus:border-primary/50 focus:bg-base-200 focus:ring-1 focus:ring-primary/20 focus:outline-none"
							placeholder={m.music_filterDiscography()}
							bind:value={filter}
							aria-label={m.music_filterDiscography()}
						/>
						{#if filter}
							<button
								class="absolute top-1/2 right-2 -translate-y-1/2 cursor-pointer rounded-full p-0.5 text-base-content/40 transition-colors hover:bg-base-300 hover:text-base-content"
								onclick={() => (filter = '')}
								aria-label={m.action_clear()}
							>
								<X class="h-3.5 w-3.5" />
							</button>
						{/if}
					</div>
				{/if}
				{#if !allInLibrary}
					<button
						class="btn btn-circle btn-sm {selectMode
							? 'btn-primary'
							: 'border border-base-300 btn-ghost'}"
						onclick={toggleSelectMode}
						title={selectMode ? m.discover_exitSelectMode() : m.discover_selectMode()}
						aria-pressed={selectMode}
					>
						{#if selectMode && allSelectableSelected}
							<XSquare class="h-4 w-4" />
						{:else}
							<CheckSquare class="h-4 w-4" />
						{/if}
					</button>
				{/if}
			</div>
		</div>

		{#if discography.length === 0}
			<p class="text-sm text-base-content/55">{m.music_noResults()}</p>
		{:else if filteredDiscography.length === 0}
			<p class="text-sm text-base-content/55">{m.music_noResults()}</p>
		{:else}
			<div class="grid grid-cols-3 gap-2 sm:gap-4 lg:grid-cols-9">
				{#each filteredDiscography as group (rowKey(group))}
					{@const item = rowItem(group)}
					<MusicRowCard
						{item}
						onAdded={() => invalidateAll()}
						selectable={selectMode}
						selected={isItemSelected(item)}
						onToggleSelect={() => toggleItemSelect(item)}
					/>
				{/each}
			</div>
		{/if}
	</div>

	{#if selectMode}
		<SelectionActionBar
			selectedCount={selection.size}
			loading={false}
			onSelectAll={handleSelectAll}
			onAdd={openSelectionAdd}
			onClear={() => selection.clear()}
		/>
	{/if}

	<BulkAddToLibraryModal
		open={addModalOpen}
		items={addModalItems}
		onClose={() => (addModalOpen = false)}
		onSuccess={selectMode ? handleSelectionAddSuccess : () => invalidateAll()}
	/>
</div>
