<script lang="ts">
	import TitleScene from '#lib/components/scene/TitleScene.svelte';
	import { withBase } from '#lib/paths.js';
	import { invalidateAll } from '$app/navigation';
	import { page } from '$app/state';
	import { SvelteMap } from 'svelte/reactivity';
	import { CheckSquare, ChevronRight, RefreshCw, Search, X, XSquare } from '@lucide/svelte';
	import * as m from '#lib/paraglide/messages.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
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
		requested?: boolean;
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
			provider: 'deezer' | 'musicbrainz';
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
	// Adding and refreshing are admin actions; viewers request from an album page.
	const isAdminUser = $derived(page.data.user?.role === 'admin');

	// A discography reads oldest-first, like every track listing in the app.
	const discography = $derived(
		[...data.releaseGroups].sort((a, b) => (a.year ?? 9999) - (b.year ?? 9999))
	);

	function sectionOf(group: ReleaseGroupRow): 'albums' | 'short' | 'other' {
		// A secondary type marks a live set, compilation, remix and so on.
		if (group.secondaryTypes.length > 0) return 'other';
		if (group.primaryType === 'Album') return 'albums';
		return group.primaryType === 'EP' || group.primaryType === 'Single' ? 'short' : 'other';
	}
	const studioAlbums = $derived(discography.filter((group) => sectionOf(group) === 'albums'));
	let otherOpen = $state(false);

	// Only worth a search bar once there's enough to scroll past.
	let filter = $state('');
	const filteredDiscography = $derived(
		filter.trim()
			? discography.filter((group) =>
					group.title.toLowerCase().includes(filter.trim().toLowerCase())
				)
			: discography
	);

	const sections = $derived(
		(
			[
				{ key: 'albums', label: m.music_tabAlbums() },
				{ key: 'short', label: m.music_sectionEpsSingles() },
				{ key: 'other', label: m.music_sectionOther() }
			] as const
		)
			.map((section) => ({
				...section,
				groups: filteredDiscography.filter((group) => sectionOf(group) === section.key)
			}))
			.filter((section) => section.groups.length > 0)
	);
	// A search reaches into the collapsed section, and so does an artist with nothing else.
	const showOther = $derived(otherOpen || filter.trim() !== '' || sections.length === 1);
	// What "select all" covers: never tiles the reader cannot see.
	const visibleDiscography = $derived(
		sections.flatMap((section) => (section.key === 'other' && !showOther ? [] : section.groups))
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
		const keys = visibleDiscography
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
		for (const group of visibleDiscography) {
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
			inLibrary: group.inLibrary,
			requested: group.requested
		};
	}

	const heroArt = $derived(data.artworkUrl ?? (discography[0] ? rowCover(discography[0]) : null));

	// "Add discography" means the studio albums. Once they are all in the library
	// the hero links to the library artist instead.
	const allInLibrary = $derived(
		studioAlbums.length > 0 && studioAlbums.every((group) => group.inLibrary)
	);
	// Select mode outlives that: singles and the rest may still be missing.
	const nothingToAdd = $derived(discography.every((group) => group.inLibrary));

	// Each album uses the same Deezer-or-MBID ref as its own quick-add.
	const fullDiscographyItems = $derived(
		studioAlbums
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

	// Only a library artist's MusicBrainz page is served from a stored copy.
	const refreshableId = $derived(
		data.provider === 'musicbrainz' && data.library ? data.libraryArtistId : null
	);
	let refreshing = $state(false);
	async function refresh() {
		if (refreshing || !refreshableId) return;
		refreshing = true;
		try {
			const response = await fetch(withBase(`/api/music/artists/${refreshableId}/refresh`), {
				method: 'POST'
			});
			const body = (await response.json().catch(() => ({}))) as { error?: string };
			if (!response.ok) throw new Error(body.error ?? m.music_refreshFailed());
			toasts.success(m.music_refreshSuccess());
			await invalidateAll();
		} catch (error) {
			toasts.error(m.music_refreshFailed(), {
				description: error instanceof Error ? error.message : undefined
			});
		} finally {
			refreshing = false;
		}
	}

	function goBack(e: MouseEvent) {
		e.preventDefault();
		if (window.history.length > 1) window.history.back();
		else window.location.href = withBase('/discover?type=music');
	}
</script>

<svelte:head><title>{artist.name} · Cinephage</title></svelte:head>

<TitleScene covers={[heroArt]} />

<div class="relative w-full px-4 pt-4 pb-20 md:px-6 lg:px-8">
	<ArtistHero
		artist={{
			...artist,
			artistType: artist.type ?? data.library?.artistType ?? null,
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
		backLabel={null}
		onBack={goBack}
		{sourceUrl}
		{deezerUrl}
		extraActions={isAdminUser && refreshableId
			? [{ key: 'refresh', icon: RefreshCw, label: m.action_refresh(), onSelect: refresh }]
			: []}
		songCount={data.library?.songCount ?? 0}
		fileStats={data.library?.fileStats ?? null}
		readOnly
		libraryHref={allInLibrary && data.libraryArtistId
			? `/library/music/artist/${data.libraryArtistId}`
			: null}
		onAddToLibrary={!isAdminUser || allInLibrary || studioAlbums.length === 0
			? null
			: openFullDiscographyAdd}
		similarArtists={data.similarArtists}
	/>

	<div class="mt-6">
		<div class="mb-3 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
			<div class="flex items-center gap-3">
				<h2 class="text-sm font-semibold text-base-content/60">
					{m.music_discography()}
				</h2>
			</div>
			<div class="flex items-center gap-2">
				{#if discography.length > 5}
					<div class="group relative w-full max-w-xs">
						<Search
							class="pointer-events-none absolute top-1/2 left-3.5 z-1 h-4 w-4 -translate-y-1/2 text-base-content/60 transition-colors group-focus-within:text-primary"
						/>
						<input
							type="text"
							class="input w-full rounded-full border-base-content/20 bg-base-200/60 pr-9 pl-10 transition-all duration-200 input-sm placeholder:text-base-content/60 hover:bg-base-200 focus:border-primary/50 focus:bg-base-200 focus:ring-1 focus:ring-primary/20 focus:outline-none"
							placeholder={m.music_filterDiscography()}
							bind:value={filter}
							aria-label={m.music_filterDiscography()}
						/>
						{#if filter}
							<button
								class="absolute top-1/2 right-2 z-1 -translate-y-1/2 cursor-pointer rounded-full p-0.5 text-base-content/60 transition-colors hover:bg-base-300 hover:text-base-content"
								onclick={() => (filter = '')}
								aria-label={m.action_clear()}
							>
								<X class="h-3.5 w-3.5" />
							</button>
						{/if}
					</div>
				{/if}
				{#if isAdminUser && !nothingToAdd}
					<button
						class="btn btn-circle btn-sm {selectMode
							? 'btn-selected'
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
			<p class="text-sm text-base-content/60">{m.music_noResults()}</p>
		{:else if filteredDiscography.length === 0}
			<p class="text-sm text-base-content/60">{m.music_noResults()}</p>
		{:else}
			{#each sections as section (section.key)}
				{const collapsible = $derived(section.key === 'other' && sections.length > 1)}
				{const open = $derived(section.key !== 'other' || showOther)}
				<section class="mb-6">
					<h3 class="mb-2 text-xs font-semibold text-base-content/60">
						{#if collapsible}
							<button
								class="flex cursor-pointer items-center gap-1 hover:text-base-content"
								onclick={() => (otherOpen = !otherOpen)}
								aria-expanded={open}
							>
								<ChevronRight class="h-3.5 w-3.5 transition-transform {open ? 'rotate-90' : ''}" />
								{section.label} ({section.groups.length})
							</button>
						{:else}
							{section.label} ({section.groups.length})
						{/if}
					</h3>
					{#if open}
						<div class="grid grid-cols-3 gap-2 gap-y-5 sm:gap-x-4 lg:grid-cols-9">
							{#each section.groups as group (rowKey(group))}
								{const item = $derived(rowItem(group))}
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
				</section>
			{/each}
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

	{#if isAdminUser}
		<BulkAddToLibraryModal
			open={addModalOpen}
			items={addModalItems}
			onClose={() => (addModalOpen = false)}
			onSuccess={selectMode ? handleSelectionAddSuccess : () => invalidateAll()}
		/>
	{/if}
</div>
