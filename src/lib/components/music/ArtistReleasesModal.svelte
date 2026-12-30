<script lang="ts">
	/**
	 * Interactive release search for a whole discography - the multi-season
	 * search of music, built on the same filters/results-list/block pieces
	 * MusicSearchModal uses for a single album/track. Every candidate already
	 * names the album it was filed under (MusicSearchService.searchForArtist),
	 * so a grab or a block just looks that id up per row instead of needing
	 * one fixed albumId for the whole modal.
	 */
	import { withBase } from '#lib/paths.js';
	import { SvelteSet, SvelteMap } from 'svelte/reactivity';
	import { ModalWrapper } from '#lib/components/ui/modal/index.js';
	import SearchHeader from '#lib/components/search/SearchHeader.svelte';
	import AcquireViaSelect from './AcquireViaSelect.svelte';
	import SearchStats from '#lib/components/search/SearchStats.svelte';
	import { downloadDebugJson as downloadJsonFile } from '#lib/components/search/debug-export.js';
	import SearchFilters from '#lib/components/search/SearchFilters.svelte';
	import SearchResultsList from '#lib/components/search/SearchResultsList.svelte';
	import type { Release } from '#lib/components/search/SearchResultRow.svelte';
	import { BlockReleaseModal } from '#lib/components/blocklist/index.js';
	import { getGrabErrorMessage } from '#lib/components/search/grab-errors.js';
	import { addToBlocklist } from '#lib/api/settings.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import * as m from '#lib/paraglide/messages.js';

	type SortField = 'score' | 'seeders' | 'size' | 'age';

	/** The subset of MusicSearchService's artist-search candidates the modal reads. */
	interface ArtistReleaseCandidate {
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
		albumId: string;
		albumTitle: string;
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

	type Props = {
		open: boolean;
		artistId: string;
		artistName: string;
		onClose: () => void;
	};

	let { open, artistId, artistName, onClose }: Props = $props();

	let releases = $state<Release[]>([]);
	/** The album each release was filed under - Release itself has no album field. */
	const albumIdByKey = new SvelteMap<string, string>();
	let searching = $state(false);
	let meta = $state<SearchMeta | null>(null);
	let showIndexerDetails = $state(false);
	let showPipelineDetails = $state(false);
	let showDebugPanel = $state(false);
	let selectedDebugRelease = $state<Record<string, unknown> | null>(null);
	let searchError = $state<string | null>(null);
	const grabbingIds = new SvelteSet<string>();
	const grabbedIds = new SvelteSet<string>();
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

	let searchedFor: string | null = null;

	$effect(() => {
		if (!open) {
			releases = [];
			meta = null;
			showIndexerDetails = false;
			showPipelineDetails = false;
			showDebugPanel = false;
			selectedDebugRelease = null;
			albumIdByKey.clear();
			searchError = null;
			showRejected = false;
			grabbingIds.clear();
			grabbedIds.clear();
			grabErrors.clear();
			filterQuery = '';
			searchedFor = null;
			blockedIds.clear();
			blockModalOpen = false;
			releaseToBlock = null;
			return;
		}
		if (artistId === searchedFor) return;
		searchedFor = artistId;
		void performSearch();
	});

	function releaseKey(release: Release): string {
		return `${release.guid}-${release.indexerId}`;
	}

	function toSearchRelease(candidate: ArtistReleaseCandidate): Release {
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
			parsed: {
				audioCodec: candidate.format,
				bitDepth: candidate.bitDepth,
				bitrateKbps: candidate.bitrateKbps,
				sampleRateKhz: candidate.sampleRateKhz
			}
		};
	}

	async function performSearch() {
		searching = true;
		searchError = null;
		try {
			const response = await fetch(withBase(`/api/music/artists/${artistId}/releases`), {
				method: 'POST'
			});
			const body = await response.json().catch(() => ({}));
			if (!response.ok) {
				searchError = body.details ?? body.error ?? m.music_searchFailed();
				releases = [];
				meta = null;
				albumIdByKey.clear();
				return;
			}
			const candidates = (body.candidates ?? []) as ArtistReleaseCandidate[];
			meta = (body.meta as SearchMeta) ?? null;
			albumIdByKey.clear();
			releases = candidates.map((candidate) => {
				const release = toSearchRelease(candidate);
				albumIdByKey.set(releaseKey(release), candidate.albumId);
				return release;
			});
		} catch (err) {
			searchError = err instanceof Error ? err.message : m.music_searchFailed();
			releases = [];
			meta = null;
			albumIdByKey.clear();
		} finally {
			searching = false;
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
				searchParams: { artistId, artistName },
				meta,
				allReleases: releases,
				filteredReleases
			},
			`search-debug-${artistName.replace(/[^a-z0-9]/gi, '-')}-${Date.now()}.json`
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

	let acquisitionProtocol = $state<'torrent' | 'debrid'>('torrent');

	async function handleGrab(release: Release): Promise<void> {
		const key = releaseKey(release);
		const albumId = albumIdByKey.get(key);
		if (!albumId) return;
		grabbingIds.add(key);
		grabErrors.delete(key);
		try {
			const response = await fetch(withBase(`/api/music/albums/${albumId}/grab`), {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					...(release.guid ? { releaseGuid: release.guid } : {}),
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
		const albumId = albumIdByKey.get(releaseKey(releaseToBlock));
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

<ModalWrapper {open} {onClose} maxWidth="5xl" labelledBy="artist-releases-modal-title" flexContent>
	<div class="shrink-0">
		<SearchHeader
			title={artistName}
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
