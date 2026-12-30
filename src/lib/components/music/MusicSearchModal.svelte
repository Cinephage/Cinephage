<script lang="ts">
	/**
	 * The album/track counterpart of the movie/TV manual-grab modal
	 * (`InteractiveSearchModal.svelte`). Reuses that modal's generic inner
	 * pieces (filters, results list, row, block modal) but talks to
	 * `MusicSearchService` via the existing music search/grab endpoints
	 * instead of `/api/search` + `/api/download/grab` - music search already
	 * has its own ranking, Soulseek pass, and per-album blocklist filtering
	 * that the generic pipeline does not reproduce.
	 */
	import { withBase } from '#lib/paths.js';
	import { SvelteSet, SvelteMap } from 'svelte/reactivity';
	import { ModalWrapper } from '#lib/components/ui/modal/index.js';
	import SearchHeader from '#lib/components/search/SearchHeader.svelte';
	import AcquireViaSelect from './AcquireViaSelect.svelte';
	import SearchStats from '#lib/components/search/SearchStats.svelte';
	import SearchFilters from '#lib/components/search/SearchFilters.svelte';
	import SearchResultsList from '#lib/components/search/SearchResultsList.svelte';
	import type { Release } from '#lib/components/search/SearchResultRow.svelte';
	import { BlockReleaseModal } from '#lib/components/blocklist/index.js';
	import { getGrabErrorMessage } from '#lib/components/search/grab-errors.js';
	import { downloadDebugJson as downloadJsonFile } from '#lib/components/search/debug-export.js';
	import { addToBlocklist } from '#lib/api/settings.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import * as m from '#lib/paraglide/messages.js';

	type SortField = 'score' | 'seeders' | 'size' | 'age';

	/** The subset of MusicSearchService.MusicReleaseCandidate the modal reads. */
	interface MusicReleaseCandidate {
		title: string;
		guid: string | null;
		indexerId: string | null;
		indexerName: string | null;
		protocol: string | null;
		size: number | null;
		seeders: number | null;
		leechers: number | null;
		downloadUrl: string | null;
		magnetUrl: string | null;
		infoHash: string | null;
		publishDate: string;
		format?: string;
		bitDepth?: number | null;
		bitrateKbps?: number | null;
		sampleRateKhz?: number | null;
		score?: number;
		accepted?: boolean;
		reasons?: string[];
		peerFile?: string;
	}

	/** Mirrors MusicSearchService.MusicSearchMeta - the response's `meta` field. */
	interface SearchMeta {
		totalResults: number;
		rejectedCount: number;
		searchTimeMs: number;
		indexerCount: number;
		indexerResults: Record<
			string,
			{ name: string; count: number; durationMs: number; error?: string }
		>;
		rejectedIndexers?: Array<{
			indexerId: string;
			indexerName: string;
			reason:
				| 'searchType'
				| 'searchSource'
				| 'disabled'
				| 'backoff'
				| 'dailyLimit'
				| 'indexerFilter'
				| 'protocol';
			message: string;
		}>;
	}

	interface Props {
		open: boolean;
		albumId: string;
		albumTitle: string;
		artistName: string;
		/** Present when opened from a track row - scopes the search; the grab is the album's. */
		trackId?: string;
		trackTitle?: string;
		onClose: () => void;
	}

	let { open, albumId, albumTitle, artistName, trackId, trackTitle, onClose }: Props = $props();

	const searchTitle = $derived(`${trackTitle ?? albumTitle} \u00b7 ${artistName}`);

	let releases = $state<Release[]>([]);
	let meta = $state<SearchMeta | null>(null);
	let searching = $state(false);
	let searchError = $state<string | null>(null);
	let showIndexerDetails = $state(false);
	let showPipelineDetails = $state(false);
	let showDebugPanel = $state(false);
	let selectedDebugRelease = $state<Record<string, unknown> | null>(null);
	const grabbingIds = new SvelteSet<string>();
	const grabbedIds = new SvelteSet<string>();
	// Music has no NNTP-streaming grab path, unlike movie/TV - always empty.
	const streamingIds = new SvelteSet<string>();
	const grabErrors = new SvelteMap<string, string>();
	const blockedIds = new SvelteSet<string>();
	let blockModalOpen = $state(false);
	let releaseToBlock = $state<Release | null>(null);
	let blocking = $state(false);

	let sortBy = $state<SortField>('score');
	let sortDir = $state<'asc' | 'desc'>('desc');
	let showRejected = $state(false);
	let filterQuery = $state('');

	let searchedKey: string | null = null;

	$effect(() => {
		if (!open) {
			latestSearch++;
			searching = false;
			releases = [];
			meta = null;
			searchError = null;
			showRejected = false;
			grabbingIds.clear();
			grabbedIds.clear();
			grabErrors.clear();
			filterQuery = '';
			searchedKey = null;
			blockedIds.clear();
			blockModalOpen = false;
			releaseToBlock = null;
			showIndexerDetails = false;
			showPipelineDetails = false;
			showDebugPanel = false;
			selectedDebugRelease = null;
			return;
		}
		const key = trackId ? `track:${trackId}` : `album:${albumId}`;
		if (key === searchedKey) return;
		searchedKey = key;
		void performSearch();
	});

	function releaseKey(release: Release): string {
		return `${release.guid}-${release.indexerId}`;
	}

	function toSearchRelease(candidate: MusicReleaseCandidate): Release {
		const protocol: Release['protocol'] =
			candidate.protocol === 'usenet' || candidate.protocol === 'streaming'
				? candidate.protocol
				: 'torrent';
		return {
			guid: candidate.guid,
			title: candidate.title,
			downloadUrl: candidate.downloadUrl,
			magnetUrl: candidate.magnetUrl,
			infoHash: candidate.infoHash ?? undefined,
			size: candidate.size ?? 0,
			seeders: candidate.seeders ?? undefined,
			leechers: candidate.leechers ?? undefined,
			publishDate: candidate.publishDate,
			indexerId: candidate.indexerId ?? '',
			indexerName: candidate.indexerName ?? m.common_unknown(),
			protocol,
			totalScore: candidate.score,
			rejected: candidate.accepted === false,
			rejections: candidate.reasons,
			peerFile: candidate.peerFile,
			parsed: {
				audioCodec: candidate.format,
				bitDepth: candidate.bitDepth,
				bitrateKbps: candidate.bitrateKbps,
				sampleRateKhz: candidate.sampleRateKhz
			}
		};
	}

	/** The track whose list `releases` is; the dialog can move on before the next list is there. */
	let listTrackId: string | undefined;
	/** The dialog shows the answer of this search only, not of one before it. */
	let latestSearch = 0;

	async function performSearch() {
		const search = ++latestSearch;
		const searchedTrackId = trackId;
		searching = true;
		searchError = null;
		try {
			const endpoint = searchedTrackId
				? `/api/music/tracks/${searchedTrackId}/search`
				: `/api/music/albums/${albumId}/search`;
			const response = await fetch(withBase(endpoint), {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ soulseek: true })
			});
			const body = await response.json().catch(() => ({}));
			if (search !== latestSearch) return;
			if (!response.ok) {
				searchError = body.details ?? body.error ?? m.music_searchFailed();
				releases = [];
				meta = null;
				return;
			}
			releases = ((body.candidates ?? []) as MusicReleaseCandidate[]).map(toSearchRelease);
			meta = (body.meta as SearchMeta) ?? null;
			listTrackId = searchedTrackId;
		} catch (err) {
			if (search !== latestSearch) return;
			searchError = err instanceof Error ? err.message : m.music_searchFailed();
			releases = [];
			meta = null;
		} finally {
			if (search === latestSearch) searching = false;
		}
	}

	const rejectionBreakdown = $derived.by(() => {
		const groups: Record<string, number> = {};
		for (const r of releases) {
			if (r.rejected && r.rejections?.length) {
				const reason = r.rejections[0];
				const key = reason.length > 30 ? reason.substring(0, 30) + '...' : reason;
				groups[key] = (groups[key] || 0) + 1;
			}
		}
		return groups;
	});

	const reportedIndexerResults = $derived.by(() => {
		if (!meta?.indexerResults) return [];
		return Object.entries(meta.indexerResults).map(([indexerId, result]) => ({
			indexerId,
			...result,
			rawCount: result.count,
			displayCount: result.count
		}));
	});

	function downloadDebugJson() {
		downloadJsonFile(
			{
				timestamp: new Date().toISOString(),
				searchParams: { albumId, albumTitle, artistName, trackId, trackTitle },
				meta,
				allReleases: releases,
				filteredReleases
			},
			`search-debug-${searchTitle.replace(/[^a-z0-9]/gi, '-')}-${Date.now()}.json`
		);
	}

	const filteredReleases = $derived.by(() => {
		let result = [...releases];
		if (!showRejected) {
			result = result.filter((r) => !r.rejected);
		}
		if (filterQuery) {
			const q = filterQuery.toLowerCase();
			result = result.filter((r) => r.title.toLowerCase().includes(q));
		}
		result.sort((a, b) => {
			let comparison = 0;
			switch (sortBy) {
				case 'score':
					comparison = (a.totalScore ?? 0) - (b.totalScore ?? 0);
					break;
				case 'seeders':
					comparison = (a.seeders ?? 0) - (b.seeders ?? 0);
					break;
				case 'size':
					comparison = a.size - b.size;
					break;
				case 'age':
					comparison = new Date(a.publishDate).getTime() - new Date(b.publishDate).getTime();
					break;
			}
			return sortDir === 'desc' ? -comparison : comparison;
		});
		return result;
	});

	// A track search still grabs at album granularity - that is already how
	// music acquisition works (TrackSearchModal did the same).
	let acquisitionProtocol = $state<'torrent' | 'debrid'>('torrent');

	async function handleGrab(release: Release): Promise<void> {
		const key = releaseKey(release);
		grabbingIds.add(key);
		grabErrors.delete(key);
		try {
			const response = await fetch(withBase(`/api/music/albums/${albumId}/grab`), {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					...(release.guid ? { releaseGuid: release.guid } : {}),
					...(listTrackId ? { trackId: listTrackId } : {}),
					acquisitionProtocol
				})
			});
			const body = await response.json().catch(() => ({}));
			if (response.ok) {
				grabbedIds.add(key);
				toasts.success(m.music_grabbed({ title: body.title ?? release.title }));
			} else {
				grabErrors.set(key, getGrabErrorMessage(body.errorCode, body.details ?? body.error));
			}
		} catch (err) {
			grabErrors.set(key, err instanceof Error ? err.message : m.music_grabFailed());
		} finally {
			grabbingIds.delete(key);
		}
	}

	function handleBlockClick(release: Release) {
		releaseToBlock = release;
		blockModalOpen = true;
	}

	async function confirmBlock(expiresInHours: number | null) {
		if (!releaseToBlock) return;
		blocking = true;
		try {
			await addToBlocklist({
				title: releaseToBlock.title,
				infoHash: releaseToBlock.infoHash ?? undefined,
				indexerId: releaseToBlock.indexerId,
				size: releaseToBlock.size,
				protocol: releaseToBlock.protocol,
				albumId,
				reason: 'manual',
				expiresInHours
			});
			blockedIds.add(releaseKey(releaseToBlock));
			toasts.success(m.blocklist_addedToBlocklist());
		} catch (err) {
			toasts.error(err instanceof Error ? err.message : m.common_failedToSave());
		} finally {
			blocking = false;
			blockModalOpen = false;
			releaseToBlock = null;
		}
	}

	function cancelBlock() {
		blockModalOpen = false;
		releaseToBlock = null;
	}
</script>

<ModalWrapper {open} {onClose} maxWidth="5xl" labelledBy="music-search-modal-title" flexContent>
	<div class="shrink-0">
		<SearchHeader
			title={searchTitle}
			searchMode="all"
			{searching}
			onRefresh={performSearch}
			{onClose}
		/>
		<AcquireViaSelect {open} bind:value={acquisitionProtocol} />
		{#if meta}
			<SearchStats
				{meta}
				searchMode="all"
				{filteredReleases}
				modeBaseReleases={releases}
				modeRejectedCount={releases.filter((r) => r.rejected).length}
				{rejectionBreakdown}
				{reportedIndexerResults}
				{showIndexerDetails}
				{showPipelineDetails}
				{showDebugPanel}
				{selectedDebugRelease}
				{releases}
				onToggleIndexerDetails={() => (showIndexerDetails = !showIndexerDetails)}
				onTogglePipelineDetails={() => (showPipelineDetails = !showPipelineDetails)}
				onToggleDebugPanel={() => (showDebugPanel = !showDebugPanel)}
				onDownloadDebugJson={downloadDebugJson}
				onSelectDebugRelease={(release) => (selectedDebugRelease = release)}
			/>
		{/if}
		<SearchFilters
			{filterQuery}
			{showRejected}
			{sortBy}
			{sortDir}
			onFilterChange={(v) => (filterQuery = v)}
			onShowRejectedChange={(v) => (showRejected = v)}
			onSortByChange={(v) => (sortBy = v)}
			onSortDirToggle={() => (sortDir = sortDir === 'desc' ? 'asc' : 'desc')}
		/>
	</div>

	<SearchResultsList
		{searching}
		{searchError}
		{filteredReleases}
		rawReleaseCount={releases.length}
		searchMode="all"
		getReleaseKey={releaseKey}
		{grabbingIds}
		{grabbedIds}
		{streamingIds}
		{grabErrors}
		showUsenetStreamButton={false}
		canUsenetStream={false}
		usenetStreamUnavailableReason={null}
		onGrab={handleGrab}
		onBlock={handleBlockClick}
		{blockedIds}
	/>

	<div class="modal-action mt-0 shrink-0 border-t border-base-300 pt-3">
		<button class="btn" onclick={onClose}>{m.action_close()}</button>
	</div>
</ModalWrapper>

<BlockReleaseModal
	open={blockModalOpen}
	releaseTitle={releaseToBlock?.title ?? ''}
	loading={blocking}
	onConfirm={confirmBlock}
	onCancel={cancelBlock}
/>
