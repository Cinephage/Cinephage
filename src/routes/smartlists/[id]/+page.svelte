<script lang="ts">
	import { fromAction } from 'svelte/attachments';
	import { withBase } from '#lib/paths.js';
	import { resolvePath } from '#lib/utils/routing.js';
	import { SvelteURLSearchParams } from 'svelte/reactivity';
	import { refreshAll } from '$app/navigation';
	import { goto } from '$app/navigation';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import { formatDisplayDateShort } from '#lib/utils/format.js';
	import ModalWrapper from '#lib/components/ui/modal/ModalWrapper.svelte';
	import ModalHeader from '#lib/components/ui/modal/ModalHeader.svelte';
	import { NotificationBell } from '#lib/components/requests/index.js';
	import {
		ArrowLeft,
		RefreshCw,
		Edit,
		Film,
		Tv,
		Search,
		X,
		Plus,
		Ban,
		Check,
		Loader2,
		Star,
		CalendarDays,
		Library,
		Music,
		Disc3,
		Ellipsis,
		Sparkles,
		ExternalLink
	} from '@lucide/svelte';
	import type { PageData } from './$types';
	import * as m from '#lib/paraglide/messages.js';
	import { refreshSmartList, addSmartListItems } from '#lib/api/index.js';
	import { imageError } from '#lib/actions/image-error.js';
	import SmartListAddDialog from '#lib/components/smartlists/SmartListAddDialog.svelte';
	import type { MusicAddScope } from '#lib/validation/schemas.js';
	import {
		formatSmartListRefresh,
		smartListAutoNote,
		smartListDisplayName,
		smartListFacts,
		smartListGenreNames,
		smartListIntervalLabel,
		smartListKindLabel,
		smartListSourceLabel
	} from '#lib/utils/smartlist-display.js';

	let { data }: { data: PageData } = $props();

	let refreshing = $state(false);
	/** Row ids: TMDB ids are numbers, music items are not, one key space is simpler. */
	let addingIds = $state<Set<string>>(new Set());
	let excludingIds = $state<Set<string>>(new Set());
	let bulkAdding = $state(false);
	let itemDetailOpen = $state(false);
	let selectedItem = $state<(typeof data.items)[number] | null>(null);
	let addChoiceItem = $state<(typeof data.items)[number] | null>(null);
	let addScopeBusy = $state<MusicAddScope | null>(null);
	/** Art URLs that 404: fall back to the media icon instead of a broken image. */
	let failedArt = $state<Set<string>>(new Set());

	function markArtFailed(itemId: string) {
		failedArt = new Set([...failedArt, itemId]);
	}

	let filterInLibrary = $state<'all' | 'in' | 'out'>('all');
	let showExcluded = $state(false);
	let searchQuery = $state('');
	let order = $state<'position' | 'rating' | 'newest' | 'title'>('position');

	type AddToLibraryResponse = {
		added: number;
		failed: number;
		alreadyInLibrary: number;
		/** Studio albums and EPs an artist-scoped music add considered. */
		albumsFound?: number;
		errors?: Array<{ tmdbId?: number | null; title?: string; mbid?: string; error: string }>;
		error?: string;
	};

	$effect(() => {
		filterInLibrary =
			data.filters.inLibrary === 'in' || data.filters.inLibrary === 'out'
				? data.filters.inLibrary
				: 'all';
		showExcluded = data.filters.showExcluded;
		searchQuery = data.filters.query ?? '';
		order = data.filters.order ?? 'position';
	});

	function openItemDetails(item: (typeof data.items)[number]): void {
		selectedItem = item;
		itemDetailOpen = true;
	}

	function closeItemDetails(): void {
		itemDetailOpen = false;
		selectedItem = null;
	}

	function formatReleaseDate(date: string | null | undefined): string | null {
		if (!date) return null;
		const parsed = new Date(date);
		if (Number.isNaN(parsed.getTime())) return date;
		return formatDisplayDateShort(date);
	}

	async function refreshList() {
		refreshing = true;
		try {
			const result = (await refreshSmartList(data.list.id)) as {
				error?: string;
				errorMessage?: string;
				status?: string;
			};

			if (result?.status === 'failed') {
				throw new Error(
					result?.errorMessage ?? result?.error ?? m.smartlists_detail_refreshFailed()
				);
			}

			await refreshAll();
		} catch (error) {
			const message = error instanceof Error ? error.message : m.smartlists_detail_refreshFailed();
			toasts.error(m.smartlists_detail_refreshFailed(), { description: message });
		} finally {
			refreshing = false;
		}
	}

	function navigateToEdit() {
		goto(resolvePath(`/smartlists/${data.list.id}/edit`));
	}

	async function addToLibrary(item: (typeof data.items)[number]) {
		const key = item.id;
		addingIds.add(key);
		addingIds = addingIds;
		try {
			const result = (await addSmartListItems(
				data.list.id,
				item.mediaType === 'music'
					? { action: 'addToLibrary', itemIds: [item.id] }
					: { action: 'addToLibrary', tmdbIds: [item.tmdbId as number] }
			)) as unknown as AddToLibraryResponse | null;

			if (!result) {
				throw new Error(m.smartlists_detail_invalidAddResponse());
			}

			if (result.failed > 0) {
				throw new Error(result.errors?.[0]?.error ?? m.smartlists_detail_failedToAddToLibrary());
			}

			toasts.success(m.smartlists_detail_addedToLibrary({ title: item.title }));
			closeItemDetails();
			await refreshAll();
		} catch (error) {
			const message =
				error instanceof Error ? error.message : m.smartlists_detail_failedToAddToLibrary();
			toasts.error(m.smartlists_detail_failedToAddToLibrary(), { description: message });
		} finally {
			addingIds.delete(key);
			addingIds = addingIds;
		}
	}

	/** Pick how much of a music item to add (one track, its album, or the artist). */
	function openAddChoice(item: (typeof data.items)[number]) {
		addChoiceItem = item;
	}

	/**
	 * Add one music item at the chosen scope. A discography can add many albums
	 * in one call, so the result reports albums rather than list items.
	 */
	async function addMusicWithScope(item: (typeof data.items)[number], scope: MusicAddScope) {
		const key = item.id;
		addingIds.add(key);
		addingIds = addingIds;
		addScopeBusy = scope;
		try {
			const result = (await addSmartListItems(data.list.id, {
				action: 'addToLibrary',
				itemIds: [item.id],
				scope
			})) as unknown as AddToLibraryResponse | null;

			if (!result) {
				throw new Error(m.smartlists_detail_invalidAddResponse());
			}
			if (result.failed > 0 && result.added === 0 && result.alreadyInLibrary === 0) {
				throw new Error(result.errors?.[0]?.error ?? m.smartlists_detail_failedToAddToLibrary());
			}

			const artist = item.artistName ?? item.title;
			if (scope === 'artist') {
				if (result.added > 0) {
					const description =
						result.failed > 0
							? m.smartlists_add_discographyFailed({ failed: result.failed })
							: result.alreadyInLibrary > 0
								? m.smartlists_add_discographySkipped({ count: result.alreadyInLibrary })
								: '';
					const message =
						result.added === 1
							? m.smartlists_add_discographyDoneOne({ artist })
							: m.smartlists_add_discographyDone({ added: result.added, artist });
					if (description) toasts.success(message, { description });
					else toasts.success(message);
				} else {
					toasts.success(m.smartlists_add_discographyNothing({ artist }));
				}
			} else if (scope === 'album' && item.musicItemKind === 'song') {
				toasts.success(m.smartlists_add_albumDone());
			} else {
				toasts.success(m.smartlists_detail_addedToLibrary({ title: item.title }));
			}

			addChoiceItem = null;
			closeItemDetails();
			await refreshAll();
		} catch (error) {
			const message =
				error instanceof Error ? error.message : m.smartlists_detail_failedToAddToLibrary();
			toasts.error(m.smartlists_detail_failedToAddToLibrary(), { description: message });
		} finally {
			addingIds.delete(key);
			addingIds = addingIds;
			addScopeBusy = null;
		}
	}

	async function excludeItem(item: (typeof data.items)[number]) {
		const key = item.id;
		excludingIds.add(key);
		excludingIds = excludingIds;
		try {
			await addSmartListItems(
				data.list.id,
				item.mediaType === 'music'
					? { action: 'exclude', itemIds: [item.id] }
					: { action: 'exclude', tmdbIds: [item.tmdbId as number] }
			);
			toasts.success(m.smartlists_detail_excludedFromList({ title: item.title }));
			closeItemDetails();
			await refreshAll();
		} finally {
			excludingIds.delete(key);
			excludingIds = excludingIds;
		}
	}

	async function includeItem(item: (typeof data.items)[number]) {
		const key = item.id;
		excludingIds.add(key);
		excludingIds = excludingIds;
		try {
			await addSmartListItems(
				data.list.id,
				item.mediaType === 'music'
					? { action: 'include', itemIds: [item.id] }
					: { action: 'include', tmdbIds: [item.tmdbId as number] }
			);
			toasts.success(m.smartlists_detail_includedInList({ title: item.title }));
			closeItemDetails();
			await refreshAll();
		} finally {
			excludingIds.delete(key);
			excludingIds = excludingIds;
		}
	}

	async function addAllToLibrary() {
		if (!confirm(m.smartlists_detail_addAllConfirm())) return;
		const eligible = data.items.filter(
			(i: (typeof data.items)[0]) => !i.inLibrary && !i.isExcluded
		);

		const payload =
			data.list.mediaType === 'music'
				? { action: 'addToLibrary' as const, itemIds: eligible.map((i) => i.id) }
				: {
						action: 'addToLibrary' as const,
						tmdbIds: eligible.map((i) => i.tmdbId).filter((id): id is number => id != null)
					};

		if (
			(payload as { itemIds?: string[] }).itemIds?.length === 0 ||
			(payload as { tmdbIds?: number[] }).tmdbIds?.length === 0
		) {
			toasts.info(m.smartlists_detail_noEligibleItems());
			return;
		}

		bulkAdding = true;
		try {
			const result = (await addSmartListItems(
				data.list.id,
				payload
			)) as unknown as AddToLibraryResponse | null;

			if (!result) {
				throw new Error(m.smartlists_detail_invalidAddResponse());
			}

			if (result.failed > 0) {
				const firstError = result.errors?.[0]?.error;
				toasts.warning(
					m.smartlists_detail_addedBulkPartial({ added: result.added, failed: result.failed }),
					{
						description: firstError
					}
				);
			}

			await refreshAll();
		} catch (error) {
			const message =
				error instanceof Error ? error.message : m.smartlists_detail_failedToAddItems();
			toasts.error(m.smartlists_detail_failedToAddItems(), { description: message });
		} finally {
			bulkAdding = false;
		}
	}

	function applyFilters(options?: { keepFocus?: boolean; replaceState?: boolean }) {
		const params = new SvelteURLSearchParams();
		if (filterInLibrary === 'in') params.set('inLibrary', 'true');
		else if (filterInLibrary === 'out') params.set('inLibrary', 'false');
		if (showExcluded) params.set('includeExcluded', 'true');
		if (order !== 'position') params.set('order', order);
		const trimmedQuery = searchQuery.trim();
		if (trimmedQuery) params.set('q', trimmedQuery);

		const queryString = params.toString();
		if (typeof window !== 'undefined') {
			const current = new URLSearchParams(window.location.search).toString();
			if (current === queryString) return;
		}
		goto(resolvePath(`/smartlists/${data.list.id}${queryString ? '?' + queryString : ''}`), {
			refreshAll: true,
			reset: !(options?.keepFocus ?? false),
			replace: options?.replaceState ?? false
		});
	}

	let searchDebounceTimeout: ReturnType<typeof setTimeout> | null = null;

	function onSearchInput() {
		if (searchDebounceTimeout) {
			clearTimeout(searchDebounceTimeout);
		}
		searchDebounceTimeout = setTimeout(() => {
			searchDebounceTimeout = null;
			applyFilters({ keepFocus: true, replaceState: true });
		}, 250);
	}

	function goToPage(page: number) {
		const params = new SvelteURLSearchParams(window.location.search);
		params.set('page', String(page));
		goto(resolvePath(`/smartlists/${data.list.id}?${params.toString()}`), { refreshAll: true });
	}

	function setOrder(value: 'position' | 'rating' | 'newest' | 'title') {
		order = value;
		applyFilters();
	}

	const filteredItems = $derived(
		data.items.filter((item: (typeof data.items)[0]) => {
			if (!showExcluded && item.isExcluded) return false;
			return true;
		})
	);

	/** What "Add N to library" would add: the visible, eligible items on this page. */
	const eligibleVisible = $derived(
		data.items.filter((item: (typeof data.items)[number]) => !item.inLibrary && !item.isExcluded)
			.length
	);

	const stats = $derived(data.stats);
	const facts = $derived(
		smartListFacts({ ...data.list, scoringProfileName: data.scoringProfileName })
	);
	const autoNote = $derived(smartListAutoNote(data.list));
	const isVideo = $derived(data.list.mediaType !== 'music');
	const kindChipClass = $derived(
		data.list.mediaType === 'movie'
			? 'bg-primary/10 text-primary'
			: data.list.mediaType === 'tv'
				? 'bg-secondary/15 text-secondary'
				: 'bg-accent/15 text-accent'
	);
	const KindIcon = $derived(
		data.list.mediaType === 'movie' ? Film : data.list.mediaType === 'tv' ? Tv : Music
	);

	function autoAddedLabel(entry: {
		albumsAutoAdded?: number | null;
		tracksAutoAdded?: number | null;
	}): string {
		const albums = entry.albumsAutoAdded ?? 0;
		const tracks = entry.tracksAutoAdded ?? 0;
		const parts: string[] = [];
		if (albums > 0)
			parts.push(
				albums === 1
					? m.smartlists_history_albumOne()
					: m.smartlists_history_albums({ count: albums })
			);
		if (tracks > 0)
			parts.push(
				tracks === 1
					? m.smartlists_history_trackOne()
					: m.smartlists_history_tracks({ count: tracks })
			);
		return parts.length > 0 ? parts.join(' · ') : '0';
	}

	function formatRefreshDuration(ms: number | null): string {
		if (ms == null) return '';
		return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
	}
</script>

<ModalWrapper open={itemDetailOpen} onClose={closeItemDetails} maxWidth="2xl">
	<ModalHeader
		title={selectedItem ? selectedItem.title : m.smartlists_detail_itemDetailsTitle()}
		onClose={closeItemDetails}
	/>

	{#if selectedItem}
		<div class="space-y-4">
			<div class="flex flex-col gap-4 sm:flex-row">
				<div class="mx-auto w-32 shrink-0 sm:mx-0">
					<div
						class="{data.list.mediaType === 'music'
							? 'aspect-square'
							: 'aspect-2/3'} overflow-hidden rounded-lg bg-base-200 shadow-sm"
					>
						{#if (selectedItem.coverUrl || selectedItem.posterPath) && !failedArt.has(selectedItem.id)}
							<img
								src={selectedItem.coverUrl ??
									withBase(`/api/images/tmdb/w342${selectedItem.posterPath}`)}
								alt={selectedItem.title}
								class="h-full w-full object-cover"
								loading="lazy"
								{@attach fromAction(imageError, () => () => markArtFailed(selectedItem!.id))}
							/>
						{:else}
							<div class="flex h-full w-full items-center justify-center">
								{#if selectedItem.mediaType === 'movie'}
									<Film class="h-8 w-8 text-base-content/30" />
								{:else if selectedItem.mediaType === 'music'}
									<Music class="h-8 w-8 text-base-content/30" />
								{:else}
									<Tv class="h-8 w-8 text-base-content/30" />
								{/if}
							</div>
						{/if}
					</div>
				</div>

				<div class="min-w-0 flex-1 space-y-3">
					<div class="flex flex-wrap items-center gap-2">
						<div
							class="badge {selectedItem.mediaType === 'movie'
								? 'badge-primary'
								: selectedItem.mediaType === 'music'
									? 'badge-accent'
									: 'badge-secondary'}"
						>
							{selectedItem.mediaType === 'movie'
								? m.smartlists_detail_badgeMovie()
								: selectedItem.mediaType === 'music'
									? m.nav_music()
									: m.smartlists_detail_badgeTvShow()}
						</div>
						{#if selectedItem.musicItemKind === 'song'}
							<div class="badge badge-outline badge-accent">
								{m.smartlists_detail_badgeSong()}
							</div>
						{/if}
						{#if selectedItem.inLibrary}
							<div class="badge badge-success">{m.smartlists_detail_badgeInLibrary()}</div>
						{/if}
						{#if selectedItem.isExcluded}
							<div class="badge badge-error">{m.smartlists_detail_badgeExcluded()}</div>
						{/if}
						{#if selectedItem.year}
							<div class="badge badge-ghost">{selectedItem.year}</div>
						{/if}
					</div>

					<div class="flex flex-wrap gap-4 text-sm text-base-content/70">
						{#if selectedItem.artistName}
							<div class="flex items-center gap-1">
								<Music class="h-4 w-4" />
								<span>{selectedItem.artistName}</span>
							</div>
						{/if}
						{#if selectedItem.voteAverage}
							<div class="flex items-center gap-1">
								<Star class="h-4 w-4 fill-warning text-warning" />
								<span>{parseFloat(selectedItem.voteAverage).toFixed(1)}</span>
							</div>
						{/if}
						{#if selectedItem.releaseDate}
							<div class="flex items-center gap-1">
								<CalendarDays class="h-4 w-4" />
								<span>{formatReleaseDate(selectedItem.releaseDate)}</span>
							</div>
						{/if}
					</div>

					{#if selectedItem.overview}
						<p class="text-sm leading-relaxed text-base-content/80">{selectedItem.overview}</p>
					{:else}
						<p class="text-sm text-base-content/60">{m.smartlists_detail_noSynopsis()}</p>
					{/if}
				</div>
			</div>

			<div class="flex flex-wrap justify-end gap-2 border-t border-base-300 pt-3">
				{#if selectedItem.isExcluded}
					<button
						type="button"
						class="btn btn-sm btn-success"
						onclick={() => includeItem(selectedItem!)}
						disabled={excludingIds.has(selectedItem!.id)}
					>
						{#if excludingIds.has(selectedItem!.id)}
							<Loader2 class="h-4 w-4 animate-spin" />
						{:else}
							<Check class="h-4 w-4" />
						{/if}
						{m.smartlists_detail_includeButton()}
					</button>
				{:else}
					{#if selectedItem.mediaType === 'music'}
						{#if selectedItem.musicItemKind === 'song'}
							<button
								type="button"
								class="btn btn-primary btn-sm"
								onclick={() => addMusicWithScope(selectedItem!, 'track')}
								disabled={addingIds.has(selectedItem!.id)}
							>
								{#if addingIds.has(selectedItem!.id) && addScopeBusy === 'track'}
									<Loader2 class="h-4 w-4 animate-spin" />
								{:else}
									<Music class="h-4 w-4" />
								{/if}
								{m.smartlists_add_scopeTrackLabel()}
							</button>
						{/if}
						{#if !selectedItem.inLibrary}
							<button
								type="button"
								class="btn btn-primary btn-sm"
								onclick={() => addMusicWithScope(selectedItem!, 'album')}
								disabled={addingIds.has(selectedItem!.id)}
							>
								{#if addingIds.has(selectedItem!.id) && addScopeBusy === 'album'}
									<Loader2 class="h-4 w-4 animate-spin" />
								{:else}
									<Disc3 class="h-4 w-4" />
								{/if}
								{selectedItem.primaryType === 'EP'
									? m.smartlists_add_scopeEpLabel()
									: m.smartlists_add_scopeAlbumLabel()}
							</button>
						{/if}
						{#if selectedItem.artistMbid || selectedItem.releaseGroupMbid || selectedItem.mbid}
							<button
								type="button"
								class="btn btn-outline btn-sm"
								onclick={() => addMusicWithScope(selectedItem!, 'artist')}
								disabled={addingIds.has(selectedItem!.id)}
							>
								{#if addingIds.has(selectedItem!.id) && addScopeBusy === 'artist'}
									<Loader2 class="h-4 w-4 animate-spin" />
								{:else}
									<Library class="h-4 w-4" />
								{/if}
								{m.smartlists_add_scopeArtistLabel()}
							</button>
						{/if}
					{:else if !selectedItem.inLibrary}
						<button
							type="button"
							class="btn btn-primary btn-sm"
							onclick={() => addToLibrary(selectedItem!)}
							disabled={addingIds.has(selectedItem!.id)}
						>
							{#if addingIds.has(selectedItem!.id)}
								<Loader2 class="h-4 w-4 animate-spin" />
							{:else}
								<Plus class="h-4 w-4" />
							{/if}
							{m.smartlists_detail_addToLibrary()}
						</button>
					{/if}
					<button
						type="button"
						class="btn btn-error btn-sm"
						onclick={() => excludeItem(selectedItem!)}
						disabled={excludingIds.has(selectedItem!.id)}
					>
						{#if excludingIds.has(selectedItem!.id)}
							<Loader2 class="h-4 w-4 animate-spin" />
						{:else}
							<Ban class="h-4 w-4" />
						{/if}
						{m.smartlists_detail_excludeButton()}
					</button>
				{/if}
			</div>
		</div>
	{/if}
</ModalWrapper>

<SmartListAddDialog
	open={addChoiceItem !== null}
	item={addChoiceItem}
	busyScope={addScopeBusy}
	onSelect={(scope) => {
		if (addChoiceItem) void addMusicWithScope(addChoiceItem, scope);
	}}
	onClose={() => {
		if (addScopeBusy === null) addChoiceItem = null;
	}}
/>

<svelte:head>
	<title>{smartListDisplayName(data.list, data.ownerName)} - {m.common_appName()}</title>
</svelte:head>

<div class="w-full">
	<div class="mb-4 flex flex-wrap items-center justify-between gap-3">
		<a href={resolvePath('/smartlists')} class="btn gap-1 btn-ghost btn-sm">
			<ArrowLeft class="h-4 w-4" />
			{m.smartlists_detail_backToSmartLists()}
		</a>
		<div class="flex items-center gap-2">
			<button class="btn btn-outline btn-sm" onclick={refreshList} disabled={refreshing}>
				<RefreshCw class="h-4 w-4 {refreshing ? 'animate-spin' : ''}" />
				{#if data.list.listSourceType === 'external-json'}
					{m.smartlists_detail_syncButton()}
				{:else}
					{m.smartlists_detail_refreshButton()}
				{/if}
			</button>
			{#if data.isAdmin || Boolean(data.list.userId)}
				<button class="btn btn-outline btn-sm" onclick={navigateToEdit}>
					<Edit class="h-4 w-4" />
					{m.smartlists_detail_editButton()}
				</button>
			{/if}
			<!-- Desktop only: mobile already has a bell inline in its own
			     app-bar header (see root +layout.svelte). -->
			<div class="hidden items-center lg:flex">
				<div class="mx-1 h-7 w-px bg-base-content/15"></div>
				<NotificationBell />
			</div>
		</div>
	</div>

	<header class="min-w-0">
		<div class="flex flex-wrap items-center gap-2">
			<span
				class="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold {kindChipClass}"
			>
				<KindIcon class="h-3.5 w-3.5"></KindIcon>
				{smartListKindLabel(data.list)}
			</span>
			<span class="badge badge-outline badge-sm">{smartListSourceLabel(data.list)}</span>
			<span class="badge badge-ghost badge-sm">
				{#if data.ownerName}
					{m.smartlists_detail_ownedBy({ name: data.ownerName })}
				{:else}
					{m.smartlists_panel_serverOwner()}
				{/if}
			</span>
		</div>
		<h1 class="mt-2 text-3xl font-bold tracking-tight sm:text-4xl">
			{smartListDisplayName(data.list, data.ownerName)}
		</h1>
		{#if data.list.description}
			<p class="mt-1.5 max-w-3xl text-sm text-base-content/70 sm:text-base">
				{data.list.description}
			</p>
		{/if}
		{#if data.listeningSummary}
			<div class="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-base-content/70">
				{#if data.listeningSummary.coldStart}
					<span>{m.smartlists_detail_listeningCold()}</span>
				{:else}
					<span>
						{m.smartlists_listeningSummary({
							plays: data.listeningSummary.creditedSessions
						})}
					</span>
					{#if data.listeningSummary.topArtists.length > 0}
						<span>
							{m.smartlists_listeningArtists({
								names: data.listeningSummary.topArtists.join(', ')
							})}
						</span>
					{/if}
					{#if data.listeningSummary.topGenres.length > 0}
						<span>
							{m.smartlists_listeningGenres({
								names: data.listeningSummary.topGenres.join(', ')
							})}
						</span>
					{/if}
				{/if}
			</div>
		{/if}
	</header>

	<div class="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
		<div class="rounded-xl border border-base-content/10 bg-base-200/50 px-4 py-3">
			<div class="text-[11px] font-semibold tracking-wide text-base-content/60 uppercase">
				{m.smartlists_detail_statInList()}
			</div>
			<div class="mt-0.5 text-2xl font-bold tabular-nums">{stats.total}</div>
			<div class="mt-0.5 text-xs text-base-content/60">
				{#if isVideo}
					{m.smartlists_detail_statInListSub({ source: smartListSourceLabel(data.list) })}
				{:else}
					{smartListSourceLabel(data.list)}
				{/if}
			</div>
		</div>
		<div class="rounded-xl border border-base-content/10 bg-base-200/50 px-4 py-3">
			<div class="text-[11px] font-semibold tracking-wide text-base-content/60 uppercase">
				{m.smartlists_detail_statInLibrary()}
			</div>
			<div class="mt-0.5 text-2xl font-bold text-success tabular-nums">{stats.inLibrary}</div>
			<div class="mt-0.5 text-xs text-base-content/60">
				{#if isVideo}
					{m.smartlists_detail_statInLibrarySub({
						onDisk: stats.onDisk,
						waiting: Math.max(0, stats.inLibrary - stats.onDisk)
					})}
				{:else}
					{m.smartlists_detail_statInLibraryMusic({ count: stats.inLibrary })}
				{/if}
			</div>
		</div>
		<div class="rounded-xl border border-base-content/10 bg-base-200/50 px-4 py-3">
			<div class="text-[11px] font-semibold tracking-wide text-base-content/60 uppercase">
				{m.smartlists_detail_statAutoAdded()}
			</div>
			<div
				class="mt-0.5 text-2xl font-bold tabular-nums {stats.autoAdded > 0 ? 'text-primary' : ''}"
			>
				{stats.autoAdded}
			</div>
			<div class="mt-0.5 text-xs text-base-content/60">
				{stats.autoAdded > 0
					? m.smartlists_detail_statAutoAddedSub()
					: m.smartlists_detail_statAutoAddedNone()}
			</div>
		</div>
		<div class="rounded-xl border border-base-content/10 bg-base-200/50 px-4 py-3">
			<div class="text-[11px] font-semibold tracking-wide text-base-content/60 uppercase">
				{m.smartlists_detail_statLastRefreshed()}
			</div>
			<div class="mt-0.5 text-2xl font-bold tabular-nums">
				{formatSmartListRefresh(data.list.lastRefreshTime)}
			</div>
			<div class="mt-0.5 text-xs text-base-content/60">
				{#if data.list.enabled !== false}
					{m.smartlists_detail_scheduleOn({
						interval: smartListIntervalLabel(data.list.refreshIntervalHours)
					})}
				{:else}
					{m.smartlists_detail_scheduleOff({
						interval: smartListIntervalLabel(data.list.refreshIntervalHours)
					})}
				{/if}
			</div>
		</div>
	</div>

	<section class="mt-3 rounded-2xl border border-base-content/10 bg-base-100 p-4">
		<div class="flex flex-wrap items-center gap-2.5">
			<span class="grid size-7 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary">
				<Sparkles class="h-3.5 w-3.5" />
			</span>
			<h2 class="text-sm font-semibold">{m.smartlists_panel_howTitle()}</h2>
			<span class="text-xs text-base-content/60">
				{smartListSourceLabel(data.list)} · {smartListIntervalLabel(data.list.refreshIntervalHours)}
			</span>
		</div>
		<div
			class="mt-2 flex flex-wrap items-baseline gap-x-3 gap-y-1 text-[13px] leading-relaxed text-base-content/60"
		>
			{#each facts as fact, index (index)}
				<span class="whitespace-nowrap">
					{#if index > 0}<span class="text-base-content/30" aria-hidden="true">
							·
						</span>{/if}{fact.label}: <b class="font-semibold text-base-content">{fact.value}</b>
				</span>
			{/each}
		</div>
		<p class="mt-1.5 text-xs text-base-content/60">{autoNote}</p>
	</section>

	<div
		class="mt-4 flex flex-col gap-3 border-b border-base-content/10 pb-3 lg:flex-row lg:items-center lg:gap-3"
	>
		<div class="flex items-center gap-2 overflow-x-auto">
			<div class="join shrink-0">
				<button
					class="btn join-item btn-xs sm:btn-sm {filterInLibrary === 'all' ? 'btn-selected' : ''}"
					onclick={() => {
						filterInLibrary = 'all';
						applyFilters();
					}}
				>
					{m.smartlists_detail_filterAll()}
					<span class="text-xs font-medium opacity-60">{stats.total}</span>
				</button>
				<button
					class="btn join-item btn-xs sm:btn-sm {filterInLibrary === 'out' ? 'btn-selected' : ''}"
					onclick={() => {
						filterInLibrary = 'out';
						applyFilters();
					}}
				>
					{m.smartlists_detail_filterNotInLibrary()}
					<span class="text-xs font-medium opacity-60">{stats.notInLibrary}</span>
				</button>
				<button
					class="btn join-item btn-xs sm:btn-sm {filterInLibrary === 'in' ? 'btn-selected' : ''}"
					onclick={() => {
						filterInLibrary = 'in';
						applyFilters();
					}}
				>
					{m.smartlists_detail_filterInLibrary()}
					<span class="text-xs font-medium opacity-60">{stats.inLibrary}</span>
				</button>
			</div>
			{#if stats.excluded > 0}
				<label class="label shrink-0 cursor-pointer gap-1.5 py-0 text-xs whitespace-nowrap">
					<input
						type="checkbox"
						class="checkbox checkbox-xs checkbox-primary"
						bind:checked={showExcluded}
						onchange={() => applyFilters()}
					/>
					<span class="label-text text-xs">{m.smartlists_detail_showExcluded()}</span>
				</label>
			{/if}
		</div>

		<div class="flex flex-wrap items-center gap-2 lg:ml-auto">
			<label class="group relative w-full sm:w-56">
				<span class="sr-only">{m.smartlists_detail_searchPlaceholder()}</span>
				<Search
					class="pointer-events-none absolute top-1/2 left-3 z-1 h-4 w-4 -translate-y-1/2 text-base-content/60"
				/>
				<input
					type="text"
					placeholder={m.smartlists_detail_searchPlaceholder()}
					class="input w-full rounded-full pr-8 pl-9 input-sm placeholder:text-base-content/60"
					bind:value={searchQuery}
					oninput={onSearchInput}
				/>
				{#if searchQuery.trim()}
					<button
						type="button"
						class="absolute top-1/2 right-2 z-1 -translate-y-1/2 cursor-pointer rounded-full p-0.5 text-base-content/60 hover:bg-base-300 hover:text-base-content"
						onclick={() => {
							if (searchDebounceTimeout) {
								clearTimeout(searchDebounceTimeout);
								searchDebounceTimeout = null;
							}
							searchQuery = '';
							applyFilters({ keepFocus: true, replaceState: true });
						}}
						aria-label={m.discover_clearSearch()}
					>
						<X class="h-3.5 w-3.5" />
					</button>
				{/if}
			</label>

			<select
				class="select w-full select-sm sm:w-auto"
				aria-label={m.smartlists_detail_sortLabel()}
				value={order}
				onchange={(event) =>
					setOrder(event.currentTarget.value as 'position' | 'rating' | 'newest' | 'title')}
			>
				<option value="position">{m.smartlists_sort_listOrder()}</option>
				{#if isVideo}
					<option value="rating">{m.smartlists_sort_highestRatedFirst()}</option>
				{/if}
				<option value="newest">{m.smartlists_sort_newestFirst()}</option>
				<option value="title">{m.smartlists_sort_titleAZ()}</option>
			</select>

			<button
				class="btn gap-1 btn-primary btn-sm"
				onclick={addAllToLibrary}
				disabled={bulkAdding || eligibleVisible === 0}
			>
				{#if bulkAdding}
					<Loader2 class="h-4 w-4 animate-spin" />
				{:else}
					<Plus class="h-4 w-4" />
				{/if}
				{eligibleVisible > 0
					? m.smartlists_detail_addCount({ count: eligibleVisible })
					: m.smartlists_detail_allInLibrary()}
			</button>
		</div>
	</div>

	{#if filteredItems.length === 0}
		<div class="mt-6 rounded-2xl border border-base-content/10 bg-base-200/30 p-10 text-center">
			<Library class="mx-auto h-12 w-12 text-base-content/30" />
			<h2 class="mt-2 text-lg font-semibold">{m.smartlists_detail_noItemsTitle()}</h2>
			<p class="mt-1 text-sm text-base-content/70">
				{#if data.pagination.totalItems === 0}
					{m.smartlists_detail_noItemsNotRefreshed()}
				{:else if data.filters.query}
					{m.smartlists_detail_noItemsMatchSearch()}
				{:else}
					{m.smartlists_detail_noItemsMatchFilters()}
				{/if}
			</p>
			{#if data.pagination.totalItems === 0}
				<button class="btn mt-4 btn-primary btn-sm" onclick={refreshList} disabled={refreshing}>
					<RefreshCw class="h-4 w-4 {refreshing ? 'animate-spin' : ''}" />
					{m.smartlists_detail_refreshNow()}
				</button>
			{/if}
		</div>
	{:else}
		<div class="mt-4 grid grid-cols-2 gap-x-4 gap-y-5 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-5">
			{#each filteredItems as item (item.id)}
				<article class="group flex min-w-0 flex-col">
					<div
						class="relative {data.list.mediaType === 'music'
							? 'aspect-square'
							: 'aspect-2/3'} overflow-hidden rounded-xl bg-base-300 shadow-sm {item.isExcluded
							? 'opacity-60'
							: ''}"
					>
						<button
							type="button"
							class="block h-full w-full cursor-pointer text-left"
							aria-label={m.smartlists_openDetails({ title: item.title })}
							onclick={() => openItemDetails(item)}
						>
							{#if (item.coverUrl || item.posterPath) && !failedArt.has(item.id)}
								<img
									src={item.coverUrl ?? withBase(`/api/images/tmdb/w342${item.posterPath}`)}
									alt={item.title}
									class="h-full w-full object-cover transition-transform duration-300 group-hover:scale-105"
									loading="lazy"
									{@attach fromAction(imageError, () => () => markArtFailed(item.id))}
								/>
							{:else}
								<div class="flex h-full w-full items-center justify-center">
									{#if item.mediaType === 'movie'}
										<Film class="h-9 w-9 text-base-content/25" />
									{:else if item.mediaType === 'music'}
										<Music class="h-9 w-9 text-base-content/25" />
									{:else}
										<Tv class="h-9 w-9 text-base-content/25" />
									{/if}
								</div>
							{/if}
						</button>

						{#if item.voteAverage}
							<span
								class="absolute bottom-2 left-2 z-10 inline-flex items-center gap-1 rounded-full bg-black/70 px-2 py-0.5 text-[11px] font-bold text-white backdrop-blur-sm"
							>
								<Star class="size-2.5 fill-amber-400 text-amber-400" />
								{parseFloat(item.voteAverage).toFixed(1)}
							</span>
						{/if}

						{#if item.musicItemKind === 'song'}
							<span class="absolute top-2 left-2 z-10 badge badge-xs badge-accent">
								{m.smartlists_detail_badgeSong()}
							</span>
						{:else if item.isExcluded}
							<span class="absolute top-2 left-2 z-10 badge badge-xs badge-error">
								{m.smartlists_detail_badgeExcluded()}
							</span>
						{:else if item.wasAutoAdded}
							<span class="absolute top-2 left-2 z-10 badge badge-xs badge-primary">
								{m.smartlists_detail_autoBadge()}
							</span>
						{/if}

						{#if item.inLibrary && !item.isExcluded}
							<span
								class="absolute top-2 right-2 z-10 grid size-6 place-items-center rounded-full bg-success text-success-content shadow-sm ring-2 ring-base-100"
								title={m.smartlists_detail_badgeInLibrary()}
							>
								<Check class="size-3.5" strokeWidth={3} />
							</span>
						{/if}
					</div>

					<h4 class="mt-2 line-clamp-2 min-h-[2.5em] text-sm leading-tight font-semibold">
						<button
							type="button"
							class="cursor-pointer text-left hover:underline"
							title={item.title}
							onclick={() => openItemDetails(item)}
						>
							{item.title}
						</button>
					</h4>
					<div
						class="mt-0.5 flex items-center gap-1.5 overflow-hidden text-xs whitespace-nowrap text-base-content/60"
					>
						<span>#{item.position + 1}</span>
						{#if item.year}
							<span>·</span><span>{item.year}</span>
						{/if}
						{#if item.artistName}
							<span>·</span><span class="truncate">{item.artistName}</span>
						{/if}
					</div>
					{#if isVideo}
						<div class="truncate text-xs text-base-content/50">
							{smartListGenreNames(item.genreIds) ||
								(item.mediaType === 'movie' ? m.common_movie() : m.common_tvShows())}
						</div>
					{/if}

					<div class="mt-2 flex min-w-0 items-center gap-1.5">
						{#if item.isExcluded}
							<span
								class="inline-flex min-w-0 flex-1 items-center gap-1.5 text-xs font-medium text-warning"
							>
								<span class="size-1.5 shrink-0 rounded-full bg-warning"></span>
								<span class="truncate">{m.smartlists_detail_badgeExcluded()}</span>
							</span>
							<button
								type="button"
								class="btn btn-success btn-xs"
								onclick={() => includeItem(item)}
								disabled={excludingIds.has(item.id)}
							>
								{#if excludingIds.has(item.id)}
									<Loader2 class="h-3 w-3 animate-spin" />
								{:else}
									<Check class="h-3 w-3" />
								{/if}
								{m.smartlists_detail_includeButton()}
							</button>
						{:else if item.inLibrary}
							<span
								class="inline-flex min-w-0 flex-1 items-center gap-1.5 text-xs font-medium {item.hasFile
									? 'text-success'
									: 'text-base-content/70'}"
							>
								<span
									class="size-1.5 shrink-0 rounded-full {item.hasFile
										? 'bg-success'
										: 'bg-base-content/40'}"
								></span>
								<span class="truncate">
									{#if item.hasFile}
										{m.smartlists_detail_onDisk()}
									{:else if isVideo}
										{m.smartlists_detail_inLibraryNoFile()}
									{:else}
										{m.smartlists_detail_badgeInLibrary()}
									{/if}
								</span>
							</span>
						{:else}
							<button
								type="button"
								class="btn flex-1 gap-1 btn-outline btn-xs"
								onclick={() =>
									item.mediaType === 'music' ? openAddChoice(item) : addToLibrary(item)}
								disabled={addingIds.has(item.id)}
							>
								{#if addingIds.has(item.id)}
									<Loader2 class="h-3 w-3 animate-spin" />
								{:else}
									<Plus class="h-3 w-3" />
								{/if}
								{m.smartlists_detail_addToLibrary()}
							</button>
						{/if}

						<details class="dropdown dropdown-end ml-auto">
							<summary
								class="btn btn-square btn-ghost btn-xs"
								aria-label={m.smartlists_card_more()}
							>
								<Ellipsis class="h-3.5 w-3.5" />
							</summary>
							<ul class="dropdown-content menu z-30 w-48 rounded-box bg-base-100 p-2 shadow-xl">
								<li>
									<button type="button" onclick={() => openItemDetails(item)}>
										{m.smartlists_detail_detailsButton()}
									</button>
								</li>
								{#if !item.inLibrary && !item.isExcluded}
									<li>
										<button
											type="button"
											onclick={() =>
												item.mediaType === 'music' ? openAddChoice(item) : addToLibrary(item)}
										>
											{m.smartlists_detail_addToLibrary()}
										</button>
									</li>
								{/if}
								{#if item.isExcluded}
									<li>
										<button type="button" onclick={() => includeItem(item)}>
											{m.smartlists_detail_includeButton()}
										</button>
									</li>
								{:else}
									<li>
										<button type="button" class="text-error" onclick={() => excludeItem(item)}>
											{m.smartlists_detail_excludeButton()}
										</button>
									</li>
								{/if}
								{#if item.tmdbId && item.mediaType !== 'music'}
									<li>
										<a
											href="https://www.themoviedb.org/{item.mediaType === 'movie'
												? 'movie'
												: 'tv'}/{item.tmdbId}"
											target="_blank"
											rel="noreferrer"
										>
											<ExternalLink class="h-3.5 w-3.5" />
											{m.smartlists_detail_openTmdb()}
										</a>
									</li>
								{/if}
							</ul>
						</details>
					</div>
				</article>
			{/each}
		</div>

		{#if data.pagination.totalPages > 1}
			<div class="mt-6 flex justify-center">
				<div class="join">
					<button
						class="btn join-item btn-sm"
						disabled={data.pagination.page <= 1}
						onclick={() => goToPage(data.pagination.page - 1)}
					>
						{m.smartlists_detail_paginationPrevious()}
					</button>
					<button class="btn join-item btn-sm">
						{m.smartlists_detail_paginationPageOf({
							page: data.pagination.page,
							totalPages: data.pagination.totalPages
						})}
					</button>
					<button
						class="btn join-item btn-sm"
						disabled={data.pagination.page >= data.pagination.totalPages}
						onclick={() => goToPage(data.pagination.page + 1)}
					>
						{m.smartlists_detail_paginationNext()}
					</button>
				</div>
			</div>
		{/if}
	{/if}

	<section class="mt-6 rounded-2xl border border-base-content/10 bg-base-100 p-4 sm:p-5">
		<div class="flex flex-wrap items-center gap-2">
			<h2 class="text-sm font-semibold">{m.smartlists_history_title()}</h2>
			<span class="text-xs text-base-content/60">{m.smartlists_detail_historySub()}</span>
			<div class="ml-auto">
				<button class="btn gap-1 btn-ghost btn-xs" onclick={refreshList} disabled={refreshing}>
					<RefreshCw class="h-3 w-3 {refreshing ? 'animate-spin' : ''}" />
					{m.smartlists_detail_refreshNow()}
				</button>
			</div>
		</div>
		{#if data.history.length === 0}
			<p class="mt-2 text-sm text-base-content/60">{m.smartlists_history_empty()}</p>
		{:else}
			<div class="mt-3 overflow-x-auto">
				<table class="table w-full table-xs">
					<thead>
						<tr class="text-base-content/60">
							<th class="font-medium">{m.smartlists_history_when()}</th>
							<th class="font-medium">{m.smartlists_history_trigger()}</th>
							<th class="font-medium">{m.smartlists_history_result()}</th>
							<th class="text-right font-medium">{m.smartlists_history_found()}</th>
							<th class="text-right font-medium">{m.smartlists_history_new()}</th>
							<th class="text-right font-medium">{m.smartlists_history_removed()}</th>
							<th class="text-right font-medium">{m.smartlists_history_added()}</th>
							<th class="text-right font-medium">{m.smartlists_history_time()}</th>
						</tr>
					</thead>
					<tbody>
						{#each data.history as entry (entry.id)}
							<tr>
								<td class="whitespace-nowrap">
									{formatSmartListRefresh(entry.startedAt ?? null)}
								</td>
								<td>
									{entry.refreshType === 'manual'
										? m.smartlists_history_manual()
										: m.smartlists_history_auto()}
								</td>
								<td
									class={entry.status === 'success'
										? 'text-success'
										: entry.status === 'failed'
											? 'text-error'
											: 'text-base-content/70'}
								>
									{entry.status === 'success'
										? m.smartlists_history_done()
										: entry.status === 'failed'
											? m.smartlists_history_failed()
											: entry.status === 'partial'
												? m.smartlists_history_partial()
												: m.smartlists_history_running()}
								</td>
								<td class="text-right tabular-nums">{entry.itemsFound ?? 0}</td>
								<td class="text-right tabular-nums">{entry.itemsNew ?? 0}</td>
								<td class="text-right tabular-nums">{entry.itemsRemoved ?? 0}</td>
								<td class="text-right tabular-nums">
									{#if data.list.mediaType === 'music'}
										{autoAddedLabel(entry)}
									{:else}
										{entry.itemsAutoAdded ?? 0}
									{/if}
								</td>
								<td class="text-right whitespace-nowrap tabular-nums">
									{formatRefreshDuration(entry.durationMs)}
								</td>
							</tr>
						{/each}
					</tbody>
				</table>
			</div>
			<p class="mt-3 text-xs text-base-content/50">{m.smartlists_history_note()}</p>
		{/if}
	</section>
</div>
