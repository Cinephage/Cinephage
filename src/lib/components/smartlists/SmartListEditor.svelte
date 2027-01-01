<script lang="ts">
	import { resolvePath } from '#lib/utils/routing.js';
	import { goto } from '$app/navigation';
	import type { SmartListMediaType } from '#lib/server/smartlists/types.js';
	import { ArrowLeft, Loader2, Film, Tv, Music, Save, Sparkles } from '@lucide/svelte';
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
		smartListAutoNote,
		smartListFacts,
		smartListMediaLabel,
		smartListSortLabel,
		smartListSourceLabel
	} from '#lib/utils/smartlist-display.js';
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
	/** Set once the user touches any field, to flag unsaved edits in the bar. */
	let dirty = $state(false);

	function markDirty() {
		dirty = true;
	}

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

	type SortFamilyId = 'popularity' | 'rating' | 'date' | 'title';
	interface SortFamily {
		id: SortFamilyId;
		label: string;
		sub: string;
		first: string;
		second: string;
	}

	const sortFamilies = $derived.by<SortFamily[]>(() => {
		const datePrefix = mediaType === 'tv' ? 'first_air_date' : 'primary_release_date';
		return [
			{
				id: 'popularity',
				label: m.smartlists_sortCard_popularity(),
				sub: m.smartlists_sortCard_popularitySub(),
				first: 'popularity.desc',
				second: 'popularity.asc'
			},
			{
				id: 'rating',
				label: m.smartlists_sortCard_topRated(),
				sub: m.smartlists_sortCard_topRatedSub(),
				first: 'vote_average.desc',
				second: 'vote_average.asc'
			},
			{
				id: 'date',
				label:
					mediaType === 'tv'
						? m.smartlists_sortCard_newEpisodes()
						: m.smartlists_sortCard_newReleases(),
				sub:
					mediaType === 'tv'
						? m.smartlists_sortCard_newEpisodesSub()
						: m.smartlists_sortCard_newReleasesSub(),
				first: `${datePrefix}.desc`,
				second: `${datePrefix}.asc`
			},
			{
				id: 'title',
				label: m.smartlists_sortCard_title(),
				sub: m.smartlists_sortCard_titleSub(),
				first: 'title.asc',
				second: 'title.desc'
			}
		];
	});

	const activeFamily = $derived<SortFamily | null>(
		sortFamilies.find((family) => family.first === sortBy || family.second === sortBy) ?? null
	);

	function chooseSortFamily(family: SortFamily) {
		if (activeFamily?.id === family.id) return;
		sortBy = family.first;
	}

	function chooseSortDirection(family: SortFamily, variant: 'first' | 'second') {
		sortBy = variant === 'first' ? family.first : family.second;
	}

	// The live recipe strip: same facts as the list page, built from the draft.
	const draftList = $derived({
		name,
		description,
		mediaType,
		listSourceType,
		presetProvider: presetProvider ?? null,
		sortBy,
		filters,
		excludeInLibrary,
		itemLimit,
		refreshIntervalHours,
		autoAddBehavior,
		autoAddLimit,
		addScope,
		minimumAvailability: list?.minimumAvailability ?? 'released',
		externalSourceConfig:
			mediaType === 'music'
				? {
						recentShare: musicRecentShare,
						songLimit: musicSongLimit,
						albumLimit: musicAlbumLimit,
						releaseTypes: musicReleaseTypes,
						lookbackDays: musicLookbackDays
					}
				: null,
		scoringProfileName:
			scoringProfiles.find((profile) => profile.id === scoringProfileId)?.name ?? null
	});
	const editorFacts = $derived([
		{
			label: m.smartlists_panel_source(),
			value: `${smartListMediaLabel(draftList)} · ${smartListSourceLabel(draftList)}`
		},
		...smartListFacts(draftList)
	]);
	const editorNote = $derived(smartListAutoNote(draftList));

	/**
	 * Empty rows leave their keys behind (watchRegion, genreMode, empty arrays).
	 * Drop them so a saved list stores only the filters it actually uses.
	 */
	function buildFiltersForSave(source: SmartListFilters): SmartListFilters {
		const out: Record<string, unknown> = {};
		for (const [key, value] of Object.entries(source)) {
			if (value === undefined || value === null || value === '') continue;
			if (Array.isArray(value) && value.length === 0) continue;
			out[key] = value;
		}
		const hasProviders = Array.isArray(out.withWatchProviders) && out.withWatchProviders.length > 0;
		if (!hasProviders) delete out.watchRegion;
		const hasGenres =
			(Array.isArray(out.withGenres) && out.withGenres.length > 0) ||
			(Array.isArray(out.withoutGenres) && out.withoutGenres.length > 0);
		if (!hasGenres) delete out.genreMode;
		return out as SmartListFilters;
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
				filters: mediaType === 'music' ? {} : buildFiltersForSave(filters),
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
			dirty = false;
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
	const backLabel = $derived(
		list
			? (list.name ?? m.smartlists_editor_backToSmartLists())
			: m.smartlists_editor_backToSmartLists()
	);
</script>

<div class="smartlist-editor w-full" oninput={markDirty} onchange={markDirty}>
	<!-- Top bar: back, unsaved state, cancel and save -->
	<div class="mb-4 flex flex-wrap items-center justify-between gap-2">
		<button class="btn max-w-full gap-1 btn-ghost btn-sm" onclick={handleCancel}>
			<ArrowLeft class="h-4 w-4 shrink-0" />
			<span class="truncate">{backLabel}</span>
		</button>
		<div class="flex items-center gap-2">
			{#if dirty}
				<span class="inline-flex items-center gap-1.5 text-xs font-medium text-warning">
					<span class="size-1.5 rounded-full bg-warning"></span>
					{m.smartlists_editor_unsaved()}
				</span>
			{/if}
			<button class="btn hidden btn-ghost btn-sm sm:inline-flex" onclick={handleCancel}>
				{m.action_cancel()}
			</button>
			<button
				class="btn gap-1 btn-primary btn-sm"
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

	{#if restricted}
		<div class="mb-4 alert py-2 text-sm">
			{m.smartlists_editor_listeningRestrictedHint()}
		</div>
	{/if}

	<!-- Identity band: name, media, owner, description -->
	<section class="rounded-2xl border border-base-content/10 bg-base-100 p-4">
		<div class="grid gap-3 lg:grid-cols-[minmax(0,1fr)_auto_14rem] lg:items-end">
			<div class="min-w-0">
				<label
					class="text-[11px] font-semibold tracking-wide text-base-content/60 uppercase"
					for="smartlist-name"
				>
					{m.smartlists_editor_listName()}
				</label>
				<input
					id="smartlist-name"
					type="text"
					bind:value={name}
					placeholder={m.smartlists_editor_namePlaceholder()}
					maxlength="100"
					class="input w-full border-0 bg-transparent px-0 text-2xl font-bold focus:bg-base-200/50"
				/>
			</div>

			<div>
				<span class="block text-[11px] font-semibold tracking-wide text-base-content/60 uppercase">
					{m.smartlists_editor_media()}
				</span>
				{#if isEditMode}
					<div
						class="mt-1 inline-flex items-center gap-1.5 rounded-lg border border-base-content/10 bg-base-200/40 px-3 py-1.5 text-sm font-medium"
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
					<div class="join mt-1">
						<button
							class="btn join-item btn-sm {mediaType === 'movie' ? 'btn-selected' : ''}"
							onclick={() => handleMediaTypeChange('movie')}
						>
							<Film class="h-4 w-4" />
							{m.common_movies()}
						</button>
						<button
							class="btn join-item btn-sm {mediaType === 'tv' ? 'btn-selected' : ''}"
							onclick={() => handleMediaTypeChange('tv')}
						>
							<Tv class="h-4 w-4" />
							{m.common_tvShows()}
						</button>
						<button
							class="btn join-item btn-sm {mediaType === 'music' ? 'btn-selected' : ''}"
							onclick={() => handleMediaTypeChange('music')}
						>
							<Music class="h-4 w-4" />
							{m.nav_music()}
						</button>
					</div>
				{/if}
			</div>

			{#if !restricted && users.length > 0}
				<div class="min-w-0">
					<label
						class="block text-[11px] font-semibold tracking-wide text-base-content/60 uppercase"
						for="ownerUserId"
					>
						{m.smartlists_editor_owner()}
					</label>
					<select id="ownerUserId" bind:value={ownerUserId} class="select mt-1 w-full select-sm">
						<option value="">{m.smartlists_editor_ownerNone()}</option>
						{#each users as owner (owner.id)}
							<option value={owner.id}>
								{owner.email ? `${owner.name} (${owner.email})` : owner.name}
							</option>
						{/each}
					</select>
				</div>
			{/if}
		</div>

		<div class="mt-3">
			<label
				class="text-[11px] font-semibold tracking-wide text-base-content/60 uppercase"
				for="smartlist-description"
			>
				{m.smartlists_editor_descriptionLabel()}
			</label>
			<input
				id="smartlist-description"
				type="text"
				bind:value={description}
				placeholder={m.smartlists_editor_descriptionPlaceholder()}
				maxlength={maxDescriptionLength}
				class="input mt-1 w-full input-sm"
			/>
			<div class="mt-1 flex flex-wrap items-center gap-x-3 text-xs text-base-content/60">
				<span>{description.length}/{maxDescriptionLength}</span>
				{#if descriptionTooLong}
					<span class="text-error">
						{m.smartlists_editor_descriptionLimit({ count: maxDescriptionLength })}
					</span>
				{/if}
				{#if !restricted && users.length > 0}
					<span class="text-base-content/50">{m.smartlists_editor_ownerHint()}</span>
				{/if}
			</div>
		</div>
	</section>

	<!-- Live recipe: the same facts the list page shows, built from this draft -->
	<section class="mt-3 rounded-2xl border border-base-content/10 bg-base-100 p-4">
		<div class="flex flex-wrap items-center gap-2.5">
			<span class="grid size-7 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary">
				<Sparkles class="h-3.5 w-3.5" />
			</span>
			<h2 class="text-sm font-semibold">{m.smartlists_panel_howTitle()}</h2>
			<span class="ml-auto text-xs text-base-content/50">{m.smartlists_editor_liveHint()}</span>
		</div>
		<div
			class="mt-2 flex flex-wrap items-baseline gap-x-3 gap-y-1 text-[13px] leading-relaxed text-base-content/60"
		>
			{#each editorFacts as fact, index (index)}
				<span class="whitespace-nowrap">
					{#if index > 0}<span class="text-base-content/30" aria-hidden="true">
							·
						</span>{/if}{fact.label}: <b class="font-semibold text-base-content">{fact.value}</b>
				</span>
			{/each}
		</div>
		<p class="mt-1.5 text-xs text-base-content/60">{editorNote}</p>
	</section>

	<div class="mt-4 grid items-start gap-4 lg:grid-cols-2">
		<!-- Left: source, filters, automation -->
		<div class="min-w-0 space-y-4">
			{#if mediaType === 'music'}
				<section class="rounded-2xl border border-base-content/10 bg-base-100 p-4">
					<div class="flex flex-wrap items-baseline gap-2">
						<h2 class="text-sm font-semibold">{m.smartlists_editor_sectionSource()}</h2>
					</div>
					<div class="mt-3">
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
					</div>
				</section>
			{:else if !restricted}
				<section class="rounded-2xl border border-base-content/10 bg-base-100 p-4">
					<div class="flex flex-wrap items-baseline gap-2">
						<h2 class="text-sm font-semibold">{m.smartlists_editor_sectionSource()}</h2>
						<span class="text-xs text-base-content/60">
							{m.smartlists_editor_sectionSourceSub()}
						</span>
					</div>
					<div class="mt-3">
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
					</div>

					{#if listSourceType === 'tmdb-discover'}
						<div class="mt-4 border-t border-base-content/10 pt-3">
							<div class="text-[11px] font-semibold tracking-wide text-base-content/60 uppercase">
								{m.smartlists_editor_sortPicks()}
							</div>
							<div class="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">
								{#each sortFamilies as family (family.id)}
									<button
										type="button"
										aria-pressed={activeFamily?.id === family.id}
										class="cursor-pointer rounded-xl border px-3 py-2 text-left transition-colors {activeFamily?.id ===
										family.id
											? 'border-primary bg-primary/10'
											: 'border-base-content/10 bg-base-200/30 hover:bg-base-200/60'}"
										onclick={() => chooseSortFamily(family)}
									>
										<span class="block text-sm font-semibold">{family.label}</span>
										<span class="mt-0.5 block text-[11px] leading-snug text-base-content/60">
											{family.sub}
										</span>
									</button>
								{/each}
							</div>
							{#if activeFamily}
								<div class="mt-2.5 flex flex-wrap items-center gap-2">
									<span class="text-xs text-base-content/60">
										{m.smartlists_editor_direction()}
									</span>
									<div class="join">
										<button
											type="button"
											class="btn join-item btn-xs {sortBy === activeFamily.first
												? 'btn-selected'
												: ''}"
											onclick={() => chooseSortDirection(activeFamily, 'first')}
										>
											{smartListSortLabel(activeFamily.first)}
										</button>
										<button
											type="button"
											class="btn join-item btn-xs {sortBy === activeFamily.second
												? 'btn-selected'
												: ''}"
											onclick={() => chooseSortDirection(activeFamily, 'second')}
										>
											{smartListSortLabel(activeFamily.second)}
										</button>
									</div>
								</div>
							{/if}
						</div>
					{/if}
				</section>

				{#if listSourceType === 'tmdb-discover'}
					<section class="rounded-2xl border border-base-content/10 bg-base-100 p-4">
						<div class="flex flex-wrap items-baseline gap-2">
							<h2 class="text-sm font-semibold">{m.smartlists_filter_title()}</h2>
							<span class="text-xs text-base-content/60">
								{m.smartlists_editor_filterAnyHint()}
							</span>
						</div>
						<div class="mt-3">
							<FilterBuilder {mediaType} bind:filters />
						</div>
					</section>
				{/if}
			{/if}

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
		</div>

		<!-- Right: preview and schedule -->
		<div class="min-w-0 space-y-4">
			{#if !restricted}
				{#if mediaType === 'music'}
					<div class="rounded-2xl border border-dashed border-base-content/20 bg-base-200/30 p-5">
						<div class="flex items-center gap-2 text-sm font-semibold">
							<Music class="h-4 w-4 text-accent" />
							{m.smartlists_music_fillsOnSaveTitle()}
						</div>
						<p class="mt-1.5 text-sm text-base-content/70">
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
			{/if}

			<SettingsPanel
				bind:itemLimit
				bind:excludeInLibrary
				bind:refreshIntervalHours
				bind:enabled
				{mediaType}
			/>
		</div>
	</div>

	<!-- Phone: Save stays in reach at the bottom of the page -->
	<div
		class="sticky bottom-4 z-20 mt-5 flex gap-2 rounded-2xl border border-base-content/10 bg-base-100/95 p-2 shadow-lg backdrop-blur sm:hidden"
	>
		<button class="btn flex-1 btn-ghost btn-sm" onclick={handleCancel}>
			{m.action_cancel()}
		</button>
		<button
			class="btn flex-1 gap-1 btn-primary btn-sm"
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
	</div>
</div>
