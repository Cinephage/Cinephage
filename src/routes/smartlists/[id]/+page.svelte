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
		ChevronDown
	} from '@lucide/svelte';
	import {
		POSTER_CORNER,
		POSTER_TAG,
		POSTER_TAG_TEXT,
		POSTER_TONE
	} from '#lib/components/ui/poster-tags.js';
	import type { PageData } from './$types';
	import * as m from '#lib/paraglide/messages.js';
	import { refreshSmartList, addSmartListItems } from '#lib/api/index.js';
	import { imageError } from '#lib/actions/image-error.js';
	import SmartListAddDialog from '#lib/components/smartlists/SmartListAddDialog.svelte';
	import type { MusicAddScope } from '#lib/validation/schemas.js';
	import {
		formatSmartListRefresh,
		smartListDisplayName,
		smartListIntervalLabel,
		smartListKicker,
		smartListRecipe,
		smartListSourceLabel
	} from '#lib/utils/smartlist-display.js';

	let { data }: { data: PageData } = $props();

	let refreshing = $state(false);
	/** Row ids: TMDB ids are numbers, music items are not, one key space is simpler. */
	let addingIds = $state<Set<string>>(new Set());
	let excludingIds = $state<Set<string>>(new Set());
	let bulkAdding = $state(false);
	let activeMobileActionCardId = $state<string | null>(null);
	let itemDetailOpen = $state(false);
	let selectedItem = $state<(typeof data.items)[number] | null>(null);
	let addChoiceItem = $state<(typeof data.items)[number] | null>(null);
	let addScopeBusy = $state<MusicAddScope | null>(null);
	/** Cover URLs that 404: fall back to the media icon instead of a broken image. */
	let failedArt = $state<Set<string>>(new Set());

	function markArtFailed(itemId: string) {
		failedArt = new Set([...failedArt, itemId]);
	}

	let filterInLibrary = $state<'all' | 'in' | 'out'>('all');
	let showExcluded = $state(false);
	let searchQuery = $state('');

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
		activeMobileActionCardId = null;
	});

	function isCompactActionMode(): boolean {
		if (typeof window === 'undefined') return false;
		return window.matchMedia('(max-width: 767px), (hover: none), (pointer: coarse)').matches;
	}

	function openItemDetails(item: (typeof data.items)[number]): void {
		selectedItem = item;
		itemDetailOpen = true;
		activeMobileActionCardId = null;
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

	function handleCardActivate(item: (typeof data.items)[number]): void {
		if (isCompactActionMode()) {
			if (activeMobileActionCardId === item.id) {
				openItemDetails(item);
			} else {
				activeMobileActionCardId = item.id;
			}
			return;
		}
		openItemDetails(item);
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
			activeMobileActionCardId = null;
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
			activeMobileActionCardId = null;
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
			activeMobileActionCardId = null;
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
			activeMobileActionCardId = null;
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

	const filteredItems = $derived(
		data.items.filter((item: (typeof data.items)[0]) => {
			if (!showExcluded && item.isExcluded) return false;
			return true;
		})
	);

	/** What "Add N not in library" would add: the visible, eligible items. */
	const eligibleVisible = $derived(
		data.items.filter((item: (typeof data.items)[number]) => !item.inLibrary && !item.isExcluded)
			.length
	);
	const autoAddModeLabel = $derived(
		data.list.autoAddBehavior === 'add_and_search'
			? m.smartlists_settings_autoSearchAddAndSearch()
			: data.list.autoAddBehavior === 'add_only'
				? m.smartlists_settings_autoSearchAddOnly()
				: ''
	);
	const autoAddLabel = $derived(
		data.list.mediaType === 'music'
			? m.smartlists_controls_addOnMusic({ count: data.list.autoAddLimit ?? 10 })
			: m.smartlists_controls_addOn({ count: data.list.autoAddLimit ?? 10 })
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
	const listeningConfig = $derived(
		(data.list.externalSourceConfig ?? {}) as {
			recentShare?: number;
			songLimit?: number;
			albumLimit?: number;
		}
	);
	const recentShare = $derived(listeningConfig.recentShare ?? 50);
	const mediaDot = $derived(
		data.list.mediaType === 'music'
			? 'bg-accent'
			: data.list.mediaType === 'movie'
				? 'bg-primary'
				: 'bg-secondary'
	);

	function formatRefreshDuration(ms: number | null): string {
		if (ms == null) return '';
		return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
	}
</script>

<svelte:head>
	<title>{smartListDisplayName(data.list, data.ownerName)} - {m.common_appName()}</title>
</svelte:head>

<div class="w-full">
	<div class="mb-6">
		<a href={resolvePath('/smartlists')} class="btn gap-1 btn-ghost btn-sm">
			<ArrowLeft class="h-4 w-4" />
			{m.smartlists_detail_backToSmartLists()}
		</a>
	</div>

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

	<div class="mb-6 flex flex-col gap-4 sm:flex-row sm:flex-wrap sm:items-start sm:justify-between">
		<div class="min-w-0">
			<div class="flex flex-wrap items-center gap-2 text-sm text-base-content/70">
				<span class="inline-block h-2 w-2 shrink-0 rounded-full {mediaDot}"></span>
				<span class="font-medium">{smartListKicker(data.list)}</span>
				{#if data.isAdmin && data.ownerName}
					<span class="text-base-content/40">·</span>
					<span>{m.smartlists_ownerFor({ name: data.ownerName })}</span>
				{/if}
			</div>
			<h1 class="mt-1 truncate text-3xl font-bold tracking-tight">
				{smartListDisplayName(data.list, data.ownerName)}
			</h1>

			{#if data.list.description}
				<p class="mt-2 max-w-3xl text-sm text-base-content/70 sm:text-base">
					{data.list.description}
				</p>
			{/if}
			{#if data.listeningSummary}
				<div class="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-base-content/70">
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
		</div>
		<div class="flex w-full gap-2 sm:w-auto">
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
			<button
				class="btn btn-primary btn-sm"
				onclick={addAllToLibrary}
				disabled={bulkAdding || eligibleVisible === 0}
			>
				{#if bulkAdding}
					<Loader2 class="h-4 w-4 animate-spin" />
				{:else}
					<Plus class="h-4 w-4" />
				{/if}
				{eligibleVisible > 0
					? m.smartlists_detail_addMissing({ count: eligibleVisible })
					: m.smartlists_detail_allInLibrary()}
			</button>
			<!-- Desktop only: mobile already has a bell inline in its own
			     app-bar header (see root +layout.svelte). -->
			<div class="hidden items-center lg:flex">
				<div class="mx-1 h-7 w-px bg-base-content/15"></div>
				<NotificationBell />
			</div>
		</div>
	</div>

	<div class="mb-4 grid grid-cols-2 gap-2.5 sm:grid-cols-4">
		<div class="rounded-xl border border-base-content/10 bg-base-200/50 px-4 py-3">
			<div class="text-2xl font-bold tabular-nums">
				{data.list.cachedItemCount ?? data.pagination.totalItems}
			</div>
			<div class="mt-0.5 text-[11px] font-semibold tracking-wide text-base-content/60 uppercase">
				{m.smartlists_detail_statInList()}
			</div>
		</div>
		<div class="rounded-xl border border-base-content/10 bg-base-200/50 px-4 py-3">
			<div class="text-2xl font-bold text-success tabular-nums">
				{data.list.itemsInLibrary ?? 0}
			</div>
			<div class="mt-0.5 text-[11px] font-semibold tracking-wide text-base-content/60 uppercase">
				{m.smartlists_detail_statInLibrary()}
			</div>
		</div>
		<div class="rounded-xl border border-base-content/10 bg-base-200/50 px-4 py-3">
			<div class="text-2xl font-bold text-primary tabular-nums">
				{data.list.itemsAutoAdded ?? 0}
			</div>
			<div class="mt-0.5 text-[11px] font-semibold tracking-wide text-base-content/60 uppercase">
				{m.smartlists_detail_statAddedByList()}
			</div>
		</div>
		<div class="rounded-xl border border-base-content/10 bg-base-200/50 px-4 py-3">
			<div class="text-2xl leading-8 font-bold tabular-nums">
				{formatSmartListRefresh(data.list.lastRefreshTime)}
			</div>
			<div class="mt-0.5 text-[11px] font-semibold tracking-wide text-base-content/60 uppercase">
				{m.smartlists_detail_statLastRefresh({
					interval: smartListIntervalLabel(data.list.refreshIntervalHours)
				})}
			</div>
		</div>
	</div>

	{#if data.list.listSourceType === 'user-listening'}
		<div class="mb-4 rounded-2xl border border-base-content/10 bg-base-200/40 p-4">
			<div class="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1">
				<h2 class="text-sm font-semibold">{m.smartlists_controls_title()}</h2>
				<span class="text-xs text-base-content/60">{m.smartlists_controls_sub()}</span>
				<a
					class="btn ml-auto btn-ghost btn-xs"
					href={resolvePath(`/smartlists/${data.list.id}/edit`)}
					data-sveltekit-preload-data="hover"
				>
					{m.smartlists_controls_edit()}
				</a>
			</div>
			<div class="grid gap-2.5 sm:grid-cols-2 xl:grid-cols-4">
				<div class="rounded-xl border border-base-content/10 bg-base-100/40 px-3 py-2.5">
					<div class="text-[11px] font-semibold tracking-wide text-base-content/60 uppercase">
						{m.smartlists_controls_addLabel()}
					</div>
					<div class="mt-1 text-sm font-semibold">
						{data.list.autoAddBehavior !== 'disabled'
							? autoAddLabel
							: m.smartlists_controls_addOff()}
					</div>
					{#if autoAddModeLabel}
						<div class="mt-0.5 text-xs text-base-content/60">{autoAddModeLabel}</div>
					{/if}
				</div>
				<div class="rounded-xl border border-base-content/10 bg-base-100/40 px-3 py-2.5">
					<div class="text-[11px] font-semibold tracking-wide text-base-content/60 uppercase">
						{m.smartlists_controls_mixLabel()}
					</div>
					<div class="mt-1 text-sm font-semibold">
						{m.smartlists_music_recentValue({ value: recentShare })}
					</div>
					<div class="mt-2 h-1.5 overflow-hidden rounded-full bg-base-content/10">
						<div class="h-full rounded-full bg-accent" style="width: {recentShare}%"></div>
					</div>
					<div class="mt-1 text-xs text-base-content/60">{m.smartlists_controls_mixSub()}</div>
				</div>
				<div class="rounded-xl border border-base-content/10 bg-base-100/40 px-3 py-2.5">
					<div class="text-[11px] font-semibold tracking-wide text-base-content/60 uppercase">
						{m.smartlists_controls_eachLabel()}
					</div>
					<div class="mt-1 text-sm font-semibold">
						{m.smartlists_controls_eachValue({
							songs: listeningConfig.songLimit ?? 0,
							albums: listeningConfig.albumLimit ?? 0
						})}
					</div>
					<div class="mt-0.5 text-xs text-base-content/60">{m.smartlists_controls_eachSub()}</div>
				</div>
				<div class="rounded-xl border border-base-content/10 bg-base-100/40 px-3 py-2.5">
					<div class="text-[11px] font-semibold tracking-wide text-base-content/60 uppercase">
						{m.smartlists_settings_scoringProfile()}
					</div>
					<div class="mt-1 text-sm font-semibold">
						{data.scoringProfileName ?? m.smartlists_settings_default()}
					</div>
					<div class="mt-0.5 text-xs text-base-content/60">
						{m.smartlists_controls_profileSub()}
					</div>
				</div>
			</div>
		</div>
	{/if}

	<div class="mb-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:gap-4">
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
				</button>
				<button
					class="btn join-item btn-xs sm:btn-sm {filterInLibrary === 'out' ? 'btn-selected' : ''}"
					onclick={() => {
						filterInLibrary = 'out';
						applyFilters();
					}}
				>
					{m.smartlists_detail_filterNotInLibrary()}
				</button>
				<button
					class="btn join-item btn-xs sm:btn-sm {filterInLibrary === 'in' ? 'btn-selected' : ''}"
					onclick={() => {
						filterInLibrary = 'in';
						applyFilters();
					}}
				>
					{m.smartlists_detail_filterInLibrary()}
				</button>
			</div>
			<label class="label shrink-0 cursor-pointer gap-1.5 py-0 whitespace-nowrap sm:gap-2">
				<input
					type="checkbox"
					class="checkbox checkbox-sm checkbox-primary"
					bind:checked={showExcluded}
					onchange={() => applyFilters()}
				/>
				<span class="label-text">{m.smartlists_detail_showExcluded()}</span>
			</label>
		</div>
		<div class="group relative w-full sm:ml-auto sm:w-72">
			<Search
				class="pointer-events-none absolute top-1/2 left-3.5 z-1 h-4 w-4 -translate-y-1/2 text-base-content/60 transition-colors group-focus-within:text-primary"
			/>
			<input
				type="text"
				placeholder={m.smartlists_detail_searchPlaceholder()}
				class="input w-full rounded-full border-base-content/20 bg-base-200/60 pr-9 pl-10 transition-all duration-200 input-md placeholder:text-base-content/60 hover:bg-base-200 focus:border-primary/50 focus:bg-base-200 focus:ring-1 focus:ring-primary/20 focus:outline-none"
				bind:value={searchQuery}
				oninput={onSearchInput}
			/>
			{#if searchQuery.trim()}
				<button
					type="button"
					class="absolute top-1/2 right-2 z-1 -translate-y-1/2 cursor-pointer rounded-full p-0.5 text-base-content/60 transition-colors hover:bg-base-300 hover:text-base-content"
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
		</div>
	</div>

	{#if filteredItems.length === 0}
		<div class="card bg-base-100 shadow-xl">
			<div class="card-body items-center text-center">
				<Library class="h-16 w-16 text-base-content/30" />
				<h2 class="card-title">{m.smartlists_detail_noItemsTitle()}</h2>
				<p class="text-base-content/70">
					{#if data.pagination.totalItems === 0}
						{m.smartlists_detail_noItemsNotRefreshed()}
					{:else if data.filters.query}
						{m.smartlists_detail_noItemsMatchSearch()}
					{:else}
						{m.smartlists_detail_noItemsMatchFilters()}
					{/if}
				</p>
				{#if data.pagination.totalItems === 0}
					<button class="btn mt-4 btn-primary" onclick={refreshList} disabled={refreshing}>
						<RefreshCw class="h-4 w-4 {refreshing ? 'animate-spin' : ''}" />
						{m.smartlists_detail_refreshNow()}
					</button>
				{/if}
			</div>
		</div>
	{:else}
		<div
			class="grid grid-cols-3 gap-3 sm:grid-cols-5 sm:gap-4 md:grid-cols-6 lg:grid-cols-9 xl:grid-cols-9"
		>
			{#each filteredItems as item (item.id)}
				<div class="group relative {item.isExcluded ? 'opacity-50' : ''}">
					<div
						class="relative {data.list.mediaType === 'music'
							? 'aspect-square'
							: 'aspect-2/3'} overflow-hidden rounded-lg bg-base-300 shadow-sm"
						role="button"
						tabindex="0"
						aria-label={m.smartlists_openDetails({ title: item.title })}
						onpointerup={() => handleCardActivate(item)}
						onkeydown={(event) => {
							if (event.key === 'Enter' || event.key === ' ') {
								event.preventDefault();
								handleCardActivate(item);
							}
						}}
					>
						{#if (item.coverUrl || item.posterPath) && !failedArt.has(item.id)}
							<img
								src={item.coverUrl ?? withBase(`/api/images/tmdb/w185${item.posterPath}`)}
								alt={item.title}
								class="h-full w-full object-cover transition-transform duration-300 group-hover:scale-105"
								loading="lazy"
								{@attach fromAction(imageError, () => () => markArtFailed(item.id))}
							/>
						{:else}
							<div class="flex h-full w-full items-center justify-center">
								{#if item.mediaType === 'movie'}
									<Film class="h-8 w-8 text-base-content/30" />
								{:else if item.mediaType === 'music'}
									<Music class="h-8 w-8 text-base-content/30" />
								{:else}
									<Tv class="h-8 w-8 text-base-content/30" />
								{/if}
							</div>
						{/if}

						<!-- Rating badge -->
						{#if item.voteAverage}
							<div class={POSTER_CORNER.topRight}>
								<span class="{POSTER_TAG} {POSTER_TONE.neutral}">
									<Star class="size-2.5 fill-warning text-warning" />
									<span class={POSTER_TAG_TEXT}>{parseFloat(item.voteAverage).toFixed(1)}</span>
								</span>
							</div>
						{/if}

						<!-- Song badge: one wanted track inside its release -->
						{#if item.musicItemKind === 'song'}
							<div class="absolute top-1.5 right-1.5 z-10">
								<span class="badge badge-xs badge-accent">
									{m.smartlists_detail_badgeSong()}
								</span>
							</div>
						{/if}

						<!-- Status badges (top-left): in library, excluded -->
						{#if item.inLibrary || item.isExcluded}
							<div class="absolute top-1.5 left-1.5 z-10 flex flex-col items-start gap-1">
								{#if item.inLibrary}
									<span
										class="inline-flex items-center gap-1 rounded-md border border-success/40 bg-base-100/85 px-1.5 py-0.5 text-[10px] font-semibold text-success backdrop-blur-sm"
									>
										<Check class="size-3" strokeWidth={3} />
										{m.smartlists_detail_badgeInLibrary()}
									</span>
								{/if}
								{#if item.isExcluded}
									<span
										class="inline-flex items-center gap-1 rounded-md border border-error/40 bg-base-100/85 px-1.5 py-0.5 text-[10px] font-semibold text-error backdrop-blur-sm"
									>
										<Ban class="size-3" strokeWidth={2.5} />
										{m.smartlists_detail_badgeExcluded()}
									</span>
								{/if}
							</div>
						{/if}

						<!-- Card actions -->
						<div
							class="absolute bottom-2 left-1/2 z-10 flex -translate-x-1/2 items-center gap-1.5 rounded-full bg-base-100/90 p-1.5 shadow-lg ring-1 ring-black/5 backdrop-blur-sm transition-opacity md:pointer-events-auto md:opacity-0 md:group-hover:opacity-100 {activeMobileActionCardId ===
							item.id
								? 'pointer-events-auto opacity-100'
								: 'pointer-events-none opacity-0'}"
						>
							{#if item.isExcluded}
								<button
									type="button"
									class="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full bg-success/95 text-success-content shadow-sm transition-transform hover:scale-105 active:scale-95 disabled:cursor-not-allowed disabled:opacity-60"
									onpointerup={(event) => event.stopPropagation()}
									onclick={() => includeItem(item)}
									disabled={excludingIds.has(item.id)}
									title={m.smartlists_detail_includeButton()}
									aria-label={m.smartlists_detail_includeButton()}
								>
									{#if excludingIds.has(item.id)}
										<Loader2 class="h-3 w-3 animate-spin" />
									{:else}
										<Check class="h-4 w-4" />
									{/if}
								</button>
							{:else}
								<button
									type="button"
									class="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full bg-error/95 text-error-content shadow-sm transition-transform hover:scale-105 active:scale-95 disabled:cursor-not-allowed disabled:opacity-60"
									onpointerup={(event) => event.stopPropagation()}
									onclick={() => excludeItem(item)}
									disabled={excludingIds.has(item.id)}
									title={m.smartlists_detail_excludeButton()}
									aria-label={m.smartlists_detail_excludeButton()}
								>
									{#if excludingIds.has(item.id)}
										<Loader2 class="h-3 w-3 animate-spin" />
									{:else}
										<Ban class="h-4 w-4" />
									{/if}
								</button>
							{/if}
						</div>
					</div>

					<!-- Title -->
					<div class="mt-1">
						<button
							type="button"
							class="line-clamp-1 w-full cursor-pointer text-left text-xs font-medium hover:underline"
							title={m.smartlists_openDetails({ title: item.title })}
							onclick={() => openItemDetails(item)}
						>
							{item.title}
						</button>
						{#if item.artistName}
							<p class="line-clamp-1 text-[10px] text-base-content/60">{item.artistName}</p>
						{/if}
						{#if item.year}
							<p class="text-[10px] text-base-content/60">{item.year}</p>
						{/if}
						<div class="mt-1.5">
							{#if item.inLibrary}
								<div class="flex items-center gap-1 text-[11px] font-medium text-success">
									<Check class="h-3 w-3" strokeWidth={3} />
									{m.smartlists_detail_badgeInLibrary()}
								</div>
							{:else if !item.isExcluded}
								<button
									type="button"
									class="btn w-full gap-1 btn-outline btn-xs"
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
									{#if item.mediaType === 'music'}
										<ChevronDown class="h-3 w-3 opacity-70" />
									{/if}
								</button>
							{/if}
						</div>
					</div>
				</div>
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

	<div class="mt-8 grid gap-4 lg:grid-cols-2">
		<section class="rounded-2xl border border-base-content/10 bg-base-200/40 p-5">
			<h2 class="text-sm font-semibold">{m.smartlists_panel_howTitle()}</h2>
			<p class="mt-2 text-sm leading-relaxed text-base-content/70">{smartListRecipe(data.list)}</p>
			<dl class="mt-4 grid grid-cols-[auto_1fr] gap-x-6 gap-y-1.5 text-sm">
				<dt class="text-base-content/60">{m.smartlists_panel_source()}</dt>
				<dd>{smartListSourceLabel(data.list)}</dd>
				<dt class="text-base-content/60">{m.smartlists_panel_schedule()}</dt>
				<dd>{m.smartlists_panel_scheduleEvery({ count: data.list.refreshIntervalHours })}</dd>
				<dt class="text-base-content/60">{m.smartlists_panel_autoAdd()}</dt>
				<dd>
					{data.list.autoAddBehavior !== 'disabled'
						? autoAddLabel
						: m.smartlists_settings_autoSearchDisabled()}
				</dd>
				{#if data.list.mediaType === 'music'}
					<dt class="text-base-content/60">{m.smartlists_scope_short()}</dt>
					<dd>
						{data.list.addScope === 'artist'
							? m.smartlists_scope_artist()
							: data.list.addScope === 'album'
								? m.smartlists_scope_album()
								: m.smartlists_scope_track()}
					</dd>
				{/if}
				<dt class="text-base-content/60">{m.smartlists_panel_owner()}</dt>
				<dd>{data.ownerName ?? m.smartlists_panel_serverOwner()}</dd>
			</dl>
		</section>

		<section class="rounded-2xl border border-base-content/10 bg-base-200/40 p-5">
			<h2 class="text-sm font-semibold">{m.smartlists_history_title()}</h2>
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
</div>
