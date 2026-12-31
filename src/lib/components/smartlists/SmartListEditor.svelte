<script lang="ts">
	import { resolvePath } from '#lib/utils/routing.js';
	import { goto } from '$app/navigation';
	import type { SmartListMediaType } from '#lib/server/smartlists/types.js';
	import { ArrowLeft, Loader2, Film, Tv, Music, Save } from '@lucide/svelte';
	import { NotificationBell } from '#lib/components/requests/index.js';
	import * as m from '#lib/paraglide/messages.js';
	import { onMount, untrack } from 'svelte';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import type { SmartListRecord, SmartListFilters } from '#lib/server/db/schema.js';
	import type { SmartListCreateRequest } from '#lib/validation/schemas.js';
	import type { RootFolderBasic as RootFolder } from '#lib/types/downloadClient.js';
	import type { CsvImportSnapshot } from '#lib/server/smartlists/import/types.js';
	import FilterBuilder from './FilterBuilder.svelte';
	import PreviewPanel from './PreviewPanel.svelte';
	import SettingsPanel from './SettingsPanel.svelte';
	import AutomationPanel from './AutomationPanel.svelte';
	import ExternalSourceConfig from './ExternalSourceConfig.svelte';
	import MusicSourceConfig from './MusicSourceConfig.svelte';
	import ListeningTuning from './ListeningTuning.svelte';
	import {
		getSmartListPreview,
		getExternalListPreview,
		createSmartList,
		updateSmartList
	} from '#lib/api/smartlists.js';

	interface ScoringProfile {
		id: string;
		name: string;
	}

	interface PreviewItem {
		id: number;
		title?: string;
		name?: string;
		poster_path: string | null;
		vote_average: number;
		release_date?: string;
		first_air_date?: string;
		overview?: string;
		inLibrary?: boolean;
	}

	interface OwnerOption {
		id: string;
		name: string;
		email: string;
		role?: string;
	}

	interface Props {
		list?: SmartListRecord | null;
		rootFolders: RootFolder[];
		scoringProfiles: ScoringProfile[];
		/** Admin-only: accounts a list can be assigned to. Empty for an owner. */
		users?: OwnerOption[];
		currentUserId?: string;
		/** Owner mode: only the tuning controls their list exposes. */
		restricted?: boolean;
		/** Admin creating a list for a specific account (from the owner page). */
		defaultOwnerId?: string;
	}

	let {
		list = null,
		rootFolders,
		scoringProfiles,
		users = [],
		currentUserId = '',
		restricted = false,
		defaultOwnerId = ''
	}: Props = $props();

	// Form state
	let saving = $state(false);

	// Basic info
	let name = $state('');
	let description = $state('');
	/** Admin-chosen owner; empty = shared (admin managed) except listening lists. */
	let ownerUserId = $state(untrack(() => defaultOwnerId));
	let mediaType = $state<SmartListMediaType>('movie');
	const maxDescriptionLength = 100;
	const descriptionTooLong = $derived(description.length > maxDescriptionLength);

	// List source type
	type ListSourceType =
		'tmdb-discover' | 'external-json' | 'playlist' | 'musicbrainz-new-releases' | 'user-listening';
	let listSourceType = $state<ListSourceType>('tmdb-discover');

	// External source config
	let externalSourceConfig = $state<{
		url?: string;
		headers?: Record<string, string>;
		listId?: string;
		username?: string;
		trackLimit?: number;
		releaseTypes?: string[];
		lookbackDays?: number;
		artistLimit?: number;
		csvImport?: CsvImportSnapshot;
	}>({});

	// Music source settings (bound to the music source panel)
	let musicPlaylistUrl = $state('');
	let musicTrackLimit = $state(50);
	let musicReleaseTypes = $state<string[]>(['Album', 'EP']);
	let musicLookbackDays = $state(30);
	let musicArtistLimit = $state(30);
	let musicRecentShare = $state(50);
	let musicSongLimit = $state(12);
	let musicAlbumLimit = $state(8);
	/** Music: what adding a pick covers (track / album / artist discography); applies to auto-add and manual defaults. */
	let addScope = $state<'track' | 'album' | 'artist'>('track');

	// Preset configuration
	let presetId = $state<string | undefined>(undefined);
	let presetProvider = $state<string | undefined>(undefined);
	let presetSettings = $state<Record<string, unknown>>(Object.create(null));
	const CSV_IMPORT = 'csv-import';
	const isCsvImport = $derived(
		listSourceType === 'external-json' && !presetId && presetProvider === CSV_IMPORT
	);

	// Filters
	let filters = $state<SmartListFilters>({});

	// Settings
	let sortBy = $state('popularity.desc');
	let itemLimit = $state(100);
	let excludeInLibrary = $state(true);
	let refreshIntervalHours = $state(24);
	let listSettingsOpen = $state(false);
	let filterCloseSignal = $state(0);
	const MOBILE_PREVIEW_ITEM_LIMIT = 50;
	let isMobileViewport = $state(false);

	// Auto-add
	let autoAddBehavior = $state<'disabled' | 'add_only' | 'add_and_search'>('disabled');
	let rootFolderId = $state('');
	let scoringProfileId = $state('');
	let autoAddMonitored = $state(true);
	let autoAddLimit = $state(10);
	/** Whether the scheduled smart-list task refreshes this list. */
	let enabled = $state(true);

	// Sync form state when list prop changes
	$effect(() => {
		if (list) {
			name = list.name ?? '';
			description = list.description ?? '';
			ownerUserId = list.userId ?? '';
			mediaType = (list.mediaType as SmartListMediaType) ?? 'movie';
			listSourceType = (list.listSourceType as typeof listSourceType) ?? 'tmdb-discover';
			externalSourceConfig = list.externalSourceConfig ?? {};
			musicPlaylistUrl = list.externalSourceConfig?.url ?? '';
			musicTrackLimit = list.externalSourceConfig?.trackLimit ?? 50;
			musicReleaseTypes = list.externalSourceConfig?.releaseTypes ?? ['Album', 'EP'];
			musicLookbackDays = list.externalSourceConfig?.lookbackDays ?? 30;
			musicArtistLimit = list.externalSourceConfig?.artistLimit ?? 30;
			musicRecentShare = list.externalSourceConfig?.recentShare ?? 50;
			musicSongLimit = list.externalSourceConfig?.songLimit ?? 12;
			musicAlbumLimit = list.externalSourceConfig?.albumLimit ?? 8;
			addScope = list.addScope === 'album' || list.addScope === 'artist' ? list.addScope : 'track';
			presetId = list.presetId ?? undefined;
			presetProvider = list.presetProvider ?? undefined;
			presetSettings = (list.presetSettings as Record<string, unknown>) ?? Object.create(null);
			filters = list.filters ?? {};
			sortBy = list.sortBy ?? 'popularity.desc';
			itemLimit = list.itemLimit ?? 100;
			excludeInLibrary = list.excludeInLibrary ?? true;
			refreshIntervalHours = list.refreshIntervalHours ?? 24;
			autoAddBehavior =
				(list.autoAddBehavior as 'disabled' | 'add_only' | 'add_and_search') ?? 'disabled';
			rootFolderId = list.rootFolderId ?? '';
			scoringProfileId = list.scoringProfileId ?? '';
			autoAddMonitored = list.autoAddMonitored ?? true;
			autoAddLimit = list.autoAddLimit ?? 10;
			enabled = list.enabled ?? true;
		}
	});

	// A listening list runs on its owner's plays, so pick someone by default.
	$effect(() => {
		if (!restricted && listSourceType === 'user-listening' && !ownerUserId && currentUserId) {
			ownerUserId = currentUserId;
		}
	});

	// Preview state
	let previewItems = $state<PreviewItem[]>([]);
	let previewLoading = $state(false);
	let previewError = $state<string | null>(null);
	let previewPage = $state(1);
	let previewTotalResults = $state(0);
	let previewTotalPages = $state(0);
	let previewUnfilteredTotal = $state(0);
	let previewDebugData = $state<
		| {
				failedItems?: Array<{ imdbId?: string; title: string; year?: number; error?: string }>;
				resolvedCount?: number;
				failedCount?: number;
				duplicatesRemoved?: number;
		  }
		| undefined
	>(undefined);

	// Debounce timer
	let debounceTimer: ReturnType<typeof setTimeout>;
	const effectivePreviewItemLimit = $derived(
		isMobileViewport ? Math.min(itemLimit, MOBILE_PREVIEW_ITEM_LIMIT) : itemLimit
	);

	onMount(() => {
		const mediaQuery = window.matchMedia('(max-width: 767px)');
		const updateMobileState = () => {
			isMobileViewport = mediaQuery.matches;
		};

		updateMobileState();
		// Owner mode exists to tune these settings, so show them straight away.
		if (restricted) listSettingsOpen = true;

		if (typeof mediaQuery.addEventListener === 'function') {
			mediaQuery.addEventListener('change', updateMobileState);
			return () => mediaQuery.removeEventListener('change', updateMobileState);
		}

		mediaQuery.addListener(updateMobileState);
		return () => mediaQuery.removeListener(updateMobileState);
	});

	// Fetch preview with debounce
	async function fetchPreview() {
		if (mediaType === 'music' || restricted) return;
		previewLoading = true;
		previewError = null;
		previewItems = [];

		try {
			const data = await getSmartListPreview({
				mediaType,
				filters,
				sortBy,
				itemLimit: effectivePreviewItemLimit,
				page: previewPage
			} as unknown as import('#lib/validation/schemas.js').SmartListPreviewRequest);
			previewItems = data.items;
			previewTotalResults = data.totalResults;
			previewTotalPages = data.totalPages;
			previewUnfilteredTotal = data.unfilteredTotal ?? data.totalResults;
			previewDebugData = undefined; // No debug data for TMDB discover
		} catch (e) {
			previewError = e instanceof Error ? e.message : m.smartlists_error_generic();
		} finally {
			previewLoading = false;
		}
	}

	// Fetch external list preview
	async function fetchExternalPreview() {
		if (mediaType === 'music' || restricted) return;
		previewLoading = true;
		previewError = null;
		previewItems = [];

		try {
			const data = await getExternalListPreview({
				mediaType,
				url: externalSourceConfig.url,
				headers: externalSourceConfig.headers,
				presetId,
				config: presetSettings,
				itemLimit: effectivePreviewItemLimit,
				page: previewPage
			});
			previewItems = data.items;
			previewTotalResults = data.totalResults;
			previewTotalPages = data.totalPages;
			previewUnfilteredTotal = data.unfilteredTotal ?? data.totalResults;
			// Capture debug data for external lists
			previewDebugData = {
				failedItems: data.failedItems,
				resolvedCount: data.resolvedCount,
				failedCount: data.failedCount,
				duplicatesRemoved: data.duplicatesRemoved
			};
		} catch (e) {
			previewError = e instanceof Error ? e.message : m.smartlists_error_generic();
		} finally {
			previewLoading = false;
		}
	}

	// A CSV import is already resolved: preview its saved items without a request.
	const CSV_PREVIEW_PAGE_SIZE = 27;
	function showCsvImportPreview() {
		previewLoading = false;
		previewError = null;
		const csvImport = externalSourceConfig.csvImport;
		const items = (csvImport?.items ?? []).slice(0, effectivePreviewItemLimit);
		const start = (previewPage - 1) * CSV_PREVIEW_PAGE_SIZE;
		previewItems = items.slice(start, start + CSV_PREVIEW_PAGE_SIZE).map((item) => ({
			id: item.tmdbId,
			title: item.title,
			name: mediaType === 'tv' ? item.title : undefined,
			poster_path: item.posterPath ?? null,
			vote_average: 0,
			release_date: item.year ? `${item.year}-01-01` : undefined,
			first_air_date: item.year ? `${item.year}-01-01` : undefined
		}));
		previewTotalResults = items.length;
		previewTotalPages = Math.ceil(items.length / CSV_PREVIEW_PAGE_SIZE);
		previewUnfilteredTotal = csvImport?.totalRows ?? 0;
		previewDebugData = csvImport
			? { resolvedCount: csvImport.matchedCount, failedCount: csvImport.unmatchedCount }
			: undefined;
	}

	function refreshPreview() {
		if (isCsvImport) {
			showCsvImportPreview();
		} else if (listSourceType === 'external-json') {
			fetchExternalPreview();
		} else {
			fetchPreview();
		}
	}

	// Debounced effect for filter changes
	$effect(() => {
		// A music list has no TMDB preview: its items appear after the first
		// refresh, not on a debounced keystroke.
		if (mediaType === 'music') {
			clearTimeout(debounceTimer);
			previewItems = [];
			previewLoading = false;
			previewError = null;
			return;
		}

		// Deep track filters by serializing (shallow tracking doesn't detect nested property changes)
		const _filtersJson = JSON.stringify(filters);
		const _externalConfigJson = JSON.stringify(externalSourceConfig);
		const _presetSettingsJson = JSON.stringify(presetSettings);
		void [sortBy, mediaType, effectivePreviewItemLimit, listSourceType, presetId, presetProvider];

		clearTimeout(debounceTimer);
		debounceTimer = setTimeout(() => {
			previewPage = 1;
			refreshPreview();
		}, 300);

		return () => clearTimeout(debounceTimer);
	});

	// Fetch on page change (no debounce needed)
	function handlePageChange(newPage: number) {
		previewPage = newPage;
		refreshPreview();
	}

	// Handle media type change - reset filters
	function handleMediaTypeChange(newType: SmartListMediaType) {
		mediaType = newType;
		// Imported rows were matched for the previous media type.
		externalSourceConfig.csvImport = undefined;
		if (newType === 'music') {
			if (
				listSourceType !== 'playlist' &&
				listSourceType !== 'musicbrainz-new-releases' &&
				listSourceType !== 'user-listening'
			) {
				listSourceType = 'playlist';
			}
			return;
		}
		if (
			listSourceType === 'playlist' ||
			listSourceType === 'musicbrainz-new-releases' ||
			listSourceType === 'user-listening'
		) {
			listSourceType = 'tmdb-discover';
		}
		// Reset genre filters since movie/tv have different genres
		filters = {
			...filters,
			withGenres: [],
			withoutGenres: []
		};
	}

	function handleFilterSectionOpen() {
		listSettingsOpen = false;
	}

	function handleListSettingsToggle(open: boolean) {
		listSettingsOpen = open;
		if (open) {
			filterCloseSignal += 1;
		}
	}

	function validateExternalSourceBeforeSave(): string | null {
		if (mediaType === 'music') {
			if (
				listSourceType !== 'playlist' &&
				listSourceType !== 'musicbrainz-new-releases' &&
				listSourceType !== 'user-listening'
			) {
				return m.smartlists_music_sourceRequired();
			}
			if (listSourceType === 'playlist') {
				const playlistUrl = musicPlaylistUrl.trim();
				if (!playlistUrl) return m.smartlists_music_playlistRequired();
				try {
					new URL(playlistUrl);
				} catch {
					return m.smartlists_music_playlistInvalid();
				}
			}
			return null;
		}

		if (listSourceType !== 'external-json') {
			return null;
		}

		if (isCsvImport) {
			return externalSourceConfig.csvImport?.items.length
				? null
				: m.smartlists_csvImport_required();
		}

		if (presetId) {
			const listIdSetting =
				typeof presetSettings.listId === 'string' ? presetSettings.listId.trim() : '';

			if (presetProvider === 'imdb-list') {
				if (!listIdSetting) {
					return m.smartlists_imdbListRequired();
				}

				if (!/^ls\d+$/i.test(listIdSetting) && !/\/list\/ls\d+/i.test(listIdSetting)) {
					return m.smartlists_imdbListInvalid();
				}
			}

			if (presetProvider === 'tmdb-list') {
				if (!listIdSetting) {
					return m.smartlists_tmdbListRequired();
				}

				if (
					!/^\d+$/.test(listIdSetting) &&
					!/^\d+-/.test(listIdSetting) &&
					!/\/list\/\d+/i.test(listIdSetting)
				) {
					return m.smartlists_tmdbListInvalid();
				}
			}

			if (presetProvider === 'trakt-list' && !listIdSetting) {
				return m.smartlists_traktListRequired();
			}

			return null;
		}

		const customUrl = externalSourceConfig.url?.trim() ?? '';
		if (!customUrl) {
			return m.smartlists_jsonUrlRequired();
		}

		try {
			new URL(customUrl);
		} catch {
			return m.smartlists_jsonUrlInvalid();
		}

		return null;
	}

	function validateAutoAddBeforeSave(): string | null {
		if (autoAddBehavior === 'disabled') {
			return null;
		}

		const trimmedRootFolderId = rootFolderId.trim();
		if (!trimmedRootFolderId) {
			return m.smartlists_editor_rootFolderRequired();
		}

		const selectedFolder = rootFolders.find((folder) => folder.id === trimmedRootFolderId);
		if (!selectedFolder) {
			return m.smartlists_editor_rootFolderNotFound();
		}

		if (selectedFolder.mediaType !== mediaType) {
			const label = (type: string) =>
				type === 'movie'
					? m.common_movie()
					: type === 'music'
						? m.nav_music()
						: m.blockedMedia_mediaTypeTV();
			return m.smartlists_editor_rootFolderWrongType({
				folderType: label(selectedFolder.mediaType),
				expectedType: label(mediaType)
			});
		}

		return null;
	}

	async function handleSubmit() {
		if (!name.trim()) {
			toasts.error(m.smartlists_editor_saveFailed(), {
				description: m.smartlists_editor_nameRequired()
			});
			return;
		}
		if (descriptionTooLong) {
			toasts.error(m.smartlists_editor_saveFailed(), {
				description: m.smartlists_editor_descriptionLimit({ count: maxDescriptionLength })
			});
			return;
		}
		if (!restricted && listSourceType === 'user-listening' && !ownerUserId) {
			toasts.error(m.smartlists_editor_saveFailed(), {
				description: m.smartlists_editor_ownerRequired()
			});
			return;
		}

		const autoAddValidationError = validateAutoAddBeforeSave();
		if (autoAddValidationError) {
			toasts.error(m.smartlists_editor_saveFailed(), { description: autoAddValidationError });
			return;
		}

		const externalValidationError = validateExternalSourceBeforeSave();
		if (externalValidationError) {
			toasts.error(m.smartlists_editor_saveFailed(), { description: externalValidationError });
			return;
		}

		saving = true;

		try {
			const normalizedDescription = description.trim();
			const musicConfig =
				mediaType === 'music'
					? {
							url: listSourceType === 'playlist' ? musicPlaylistUrl.trim() : undefined,
							trackLimit: musicTrackLimit,
							releaseTypes: musicReleaseTypes,
							lookbackDays: musicLookbackDays,
							artistLimit: musicArtistLimit,
							recentShare: musicRecentShare,
							songLimit: musicSongLimit,
							albumLimit: musicAlbumLimit
						}
					: isCsvImport
						? { csvImport: externalSourceConfig.csvImport }
						: { ...externalSourceConfig, csvImport: undefined };
			const body = {
				name,
				description: normalizedDescription || undefined,
				// Only an admin chooses the owner; owners cannot hand a list on.
				userId: restricted ? undefined : ownerUserId || null,
				mediaType,
				listSourceType,
				externalSourceConfig: musicConfig,
				// In edit mode a cleared preset must be sent as null: JSON drops undefined,
				// and an omitted presetId tells the server to keep the stored preset.
				presetId: mediaType === 'music' ? undefined : (presetId ?? (list ? null : undefined)),
				presetProvider:
					mediaType === 'music' ? undefined : (presetProvider ?? (list ? null : undefined)),
				presetSettings: mediaType === 'music' ? undefined : presetSettings,
				filters: mediaType === 'music' ? {} : filters,
				sortBy,
				itemLimit,
				excludeInLibrary,
				refreshIntervalHours,
				enabled,
				autoAddBehavior,
				rootFolderId: rootFolderId || undefined,
				scoringProfileId: scoringProfileId || undefined,
				autoAddMonitored,
				autoAddLimit,
				addScope:
					mediaType === 'music'
						? addScope === 'track' && listSourceType !== 'user-listening'
							? 'album'
							: addScope
						: undefined
			};

			const result = list
				? await updateSmartList(list.id, body as unknown as Partial<SmartListCreateRequest>)
				: await createSmartList(body as unknown as SmartListCreateRequest);
			await goto(resolvePath(`/smartlists/${result.id}`));
		} catch (e) {
			toasts.error(m.smartlists_editor_saveFailed(), {
				description: e instanceof Error ? e.message : m.smartlists_error_generic()
			});
		} finally {
			saving = false;
		}
	}

	function handleCancel() {
		if (list) {
			goto(resolvePath(`/smartlists/${list.id}`));
		} else {
			goto(resolvePath('/smartlists'));
		}
	}

	const isEditMode = $derived(!!list);
</script>

<div class="smartlist-editor w-full">
	<!-- Header -->
	<div class="mb-6">
		<button class="btn gap-1 btn-ghost btn-sm" onclick={handleCancel}>
			<ArrowLeft class="h-4 w-4" />
			{m.smartlists_editor_backToSmartLists()}
		</button>
	</div>

	{#if restricted}
		<div class="mb-4 alert py-2 text-sm">
			{m.smartlists_editor_listeningRestrictedHint()}
		</div>
	{/if}

	<div class="mb-6 flex flex-col gap-4 xl:flex-row xl:items-start xl:justify-between">
		<div class="flex min-w-0 flex-1 items-center gap-3 sm:gap-4">
			{#if mediaType === 'movie'}
				<Film class="h-7 w-7 shrink-0 text-primary sm:h-8 sm:w-8" />
			{:else if mediaType === 'music'}
				<Music class="h-7 w-7 shrink-0 text-accent sm:h-8 sm:w-8" />
			{:else}
				<Tv class="h-7 w-7 shrink-0 text-secondary sm:h-8 sm:w-8" />
			{/if}
			<div class="min-w-0 flex-1">
				<input
					type="text"
					bind:value={name}
					placeholder={m.smartlists_editor_namePlaceholder()}
					class="input w-full input-ghost px-0 text-xl font-bold focus:bg-base-200 sm:text-2xl"
				/>
			</div>
		</div>

		<div class="flex w-full flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center xl:w-auto">
			<!-- Media type: fixed once the list exists, so edit shows it as a label -->
			{#if isEditMode}
				<div
					class="flex items-center gap-2 rounded-lg border border-base-300 bg-base-200/40 px-3 py-1.5 text-sm font-medium"
				>
					{#if mediaType === 'movie'}
						<Film class="h-4 w-4 text-primary" />
						{m.common_movies()}
					{:else if mediaType === 'music'}
						<Music class="h-4 w-4 text-accent" />
						{m.nav_music()}
					{:else}
						<Tv class="h-4 w-4 text-secondary" />
						{m.common_tvShows()}
					{/if}
				</div>
			{:else}
				<div class="join w-full sm:w-auto">
					<button
						class="btn join-item flex-1 btn-sm sm:flex-none {mediaType === 'movie'
							? 'btn-selected'
							: ''}"
						onclick={() => handleMediaTypeChange('movie')}
					>
						<Film class="h-4 w-4" />
						{m.common_movies()}
					</button>
					<button
						class="btn join-item flex-1 btn-sm sm:flex-none {mediaType === 'tv'
							? 'btn-selected'
							: ''}"
						onclick={() => handleMediaTypeChange('tv')}
					>
						<Tv class="h-4 w-4" />
						{m.common_tvShows()}
					</button>
					<button
						class="btn join-item flex-1 btn-sm sm:flex-none {mediaType === 'music'
							? 'btn-selected'
							: ''}"
						onclick={() => handleMediaTypeChange('music')}
					>
						<Music class="h-4 w-4" />
						{m.nav_music()}
					</button>
				</div>
			{/if}

			<button
				class="btn w-full btn-primary sm:w-auto"
				onclick={handleSubmit}
				disabled={saving || !name.trim() || descriptionTooLong}
			>
				{#if saving}
					<Loader2 class="h-4 w-4 animate-spin" />
				{:else}
					<Save class="h-4 w-4" />
				{/if}
				{isEditMode ? m.smartlists_editor_saveChanges() : m.smartlists_editor_createList()}
			</button>
			<!-- Desktop only: mobile already has a bell inline in its own
			     app-bar header (see root +layout.svelte). -->
			<div class="hidden items-center lg:flex">
				<div class="mx-1 h-7 w-px bg-base-content/15"></div>
				<NotificationBell />
			</div>
		</div>
	</div>

	<!-- Main content - side by side -->
	<div class="flex flex-col items-start gap-6 lg:flex-row">
		<!-- Left Panel: Filters -->
		<div class="w-full space-y-4 {restricted ? 'max-w-3xl' : 'lg:w-2/5'}">
			<!-- Description -->
			<div class="form-control">
				<textarea
					id="smartlist-description"
					bind:value={description}
					placeholder={m.smartlists_editor_descriptionPlaceholder()}
					class="textarea h-20 w-full resize-none textarea-sm"
					maxlength={maxDescriptionLength}></textarea>
				<div class="pt-1">
					<p class="text-xs {descriptionTooLong ? 'text-error' : 'text-base-content/60'}">
						{description.length}/{maxDescriptionLength}
						{#if descriptionTooLong}
							<span class="mt-0.5 text-xs text-error">
								- {m.profiles_maxLength({ count: maxDescriptionLength })}
							</span>
						{/if}
					</p>
				</div>
			</div>

			<!-- Owner (admin only): hands the list to an account or leaves it shared -->
			{#if !restricted && users.length > 0}
				<div class="form-control">
					<label class="label py-1" for="ownerUserId">
						<span class="label-text text-xs font-medium text-base-content/60">
							{m.smartlists_editor_owner()}
						</span>
					</label>
					<select
						id="ownerUserId"
						bind:value={ownerUserId}
						class="select-bordered select w-full select-sm"
					>
						<option value="">{m.smartlists_editor_ownerNone()}</option>
						{#each users as owner (owner.id)}
							<option value={owner.id}>
								{owner.email ? `${owner.name} (${owner.email})` : owner.name}
							</option>
						{/each}
					</select>
					<p class="mt-1 text-xs text-base-content/60">{m.smartlists_editor_ownerHint()}</p>
				</div>
			{/if}

			<!-- Source Configuration -->
			{#if mediaType === 'music'}
				{#if restricted}
					{#if listSourceType === 'user-listening'}
						<ListeningTuning
							bind:recentShare={musicRecentShare}
							bind:songLimit={musicSongLimit}
							bind:albumLimit={musicAlbumLimit}
						/>
					{/if}
				{:else}
					<MusicSourceConfig
						bind:sourceType={listSourceType}
						bind:url={musicPlaylistUrl}
						bind:trackLimit={musicTrackLimit}
						bind:releaseTypes={musicReleaseTypes}
						bind:lookbackDays={musicLookbackDays}
						bind:artistLimit={musicArtistLimit}
						bind:recentShare={musicRecentShare}
						bind:songLimit={musicSongLimit}
						bind:albumLimit={musicAlbumLimit}
					/>
				{/if}
			{:else if !restricted}
				<ExternalSourceConfig
					bind:sourceType={listSourceType}
					bind:presetId
					bind:presetProvider
					bind:presetSettings
					customUrl={externalSourceConfig.url}
					customHeaders={externalSourceConfig.headers}
					csvImport={externalSourceConfig.csvImport}
					{mediaType}
					onChange={(data) => {
						externalSourceConfig.url = data.customUrl;
						externalSourceConfig.headers = data.customHeaders;
						externalSourceConfig.csvImport = data.csvImport;
					}}
				/>
			{/if}

			<!-- Filters (only for TMDB Discover, admins only) -->
			{#if !restricted && listSourceType === 'tmdb-discover'}
				<FilterBuilder
					{mediaType}
					bind:filters
					forceCloseSignal={filterCloseSignal}
					onSectionOpen={handleFilterSectionOpen}
					onSortByChange={(data) => (sortBy = data.sortBy)}
				/>
			{/if}

			<!-- Automation: visible beside the source so auto-add and search are set while building the list -->
			<AutomationPanel
				{mediaType}
				allowTrackScope={mediaType === 'music' && listSourceType === 'user-listening'}
				bind:addScope
				bind:autoAddBehavior
				bind:autoAddLimit
				bind:rootFolderId
				bind:scoringProfileId
				bind:autoAddMonitored
				{rootFolders}
				{scoringProfiles}
			/>

			<!-- Settings -->
			<SettingsPanel
				bind:sortBy
				bind:itemLimit
				bind:excludeInLibrary
				bind:refreshIntervalHours
				bind:enabled
				bind:open={listSettingsOpen}
				onToggle={handleListSettingsToggle}
				{mediaType}
				{listSourceType}
			/>
		</div>

		<!-- Right Panel: Preview (admin only) -->
		{#if !restricted}
			<div class="w-full lg:w-3/5">
				{#if mediaType === 'music'}
					<div class="rounded-lg border border-dashed border-base-300 bg-base-200/30 p-6">
						<div class="mb-2 flex items-center gap-2 font-medium">
							<Music class="h-5 w-5 text-accent" />
							{m.smartlists_music_fillsOnSaveTitle()}
						</div>
						<p class="text-sm text-base-content/70">
							{m.smartlists_music_fillsOnSaveBody()}
						</p>
					</div>
				{:else}
					<PreviewPanel
						items={previewItems}
						loading={previewLoading}
						error={previewError}
						page={previewPage}
						totalResults={previewTotalResults}
						totalPages={previewTotalPages}
						{mediaType}
						itemLimit={effectivePreviewItemLimit}
						unfilteredTotal={previewUnfilteredTotal}
						onPageChange={handlePageChange}
						onRetry={refreshPreview}
						debugData={{
							timestamp: new Date().toISOString(),
							listType: listSourceType,
							configuration: {
								mediaType,
								filters: filters as Record<string, unknown>,
								sortBy,
								itemLimit: effectivePreviewItemLimit,
								excludeInLibrary,
								listSourceType,
								presetId,
								presetProvider,
								externalSourceConfig
							},
							pagination: {
								page: previewPage,
								totalPages: previewTotalPages,
								totalResults: previewTotalResults,
								unfilteredTotal: previewUnfilteredTotal
							},
							items: previewItems,
							failedItems: previewDebugData?.failedItems,
							metadata: previewDebugData
								? {
										resolvedCount: previewDebugData.resolvedCount,
										failedCount: previewDebugData.failedCount,
										duplicatesRemoved: previewDebugData.duplicatesRemoved
									}
								: undefined
						}}
					/>
				{/if}
			</div>
		{/if}
	</div>
</div>
