<script lang="ts">
	import { AlertTriangle, RefreshCw } from '@lucide/svelte';
	import InteractiveSearchModal from './InteractiveSearchModal.svelte';
	import type { SearchMode } from './InteractiveSearchModal.svelte';
	import type { Release } from './SearchResultRow.svelte';
	import { getMovie, getSeries } from '#lib/api/library.js';
	import { grabRelease } from '#lib/api/downloads.js';
	import { ApiError } from '#lib/api/client.js';
	import type { GrabResponse } from '#lib/types/queue.js';
	import { ConfirmationModal } from '#lib/components/ui/modal/index.js';
	import * as m from '#lib/paraglide/messages.js';

	interface Props {
		open: boolean;
		movieId?: string;
		seriesId?: string;
		season?: number;
		episode?: number;
		searchMode?: SearchMode;
		/** TV-only: resolves season/episode numbers to local episode row IDs */
		resolveEpisodeIds?: (season: number, episodes: number[]) => string[];
		onClose: () => void;
	}

	let {
		open,
		movieId,
		seriesId,
		season,
		episode,
		searchMode = 'all',
		resolveEpisodeIds,
		onClose
	}: Props = $props();

	/** Resolve the season/episode targeting for a TV grab from the release's parsed episode info. */
	function resolveTvTarget(release: Release): { seasonNumber?: number; episodeIds?: string[] } {
		const match = release.episodeMatch ?? release.parsed?.episode;
		let seasonNumber: number | undefined;
		let episodeIds: string[] | undefined;

		if (match) {
			if (match.isSeasonPack && match.season !== undefined) {
				seasonNumber = match.season;
			} else if (match.seasons && match.seasons.length === 1) {
				seasonNumber = match.seasons[0];
			} else if (match.season !== undefined && match.episodes?.length) {
				seasonNumber = match.season;
				episodeIds = lookupEpisodeIds(match.season, match.episodes);
			}
		}

		// Fall back to the search context when the release had no usable episode match
		if (seasonNumber === undefined && season !== undefined) {
			seasonNumber = season;
			if (episode !== undefined) {
				episodeIds = lookupEpisodeIds(season, [episode]);
			}
		}

		return { seasonNumber, episodeIds };
	}

	/**
	 * Map season/episode numbers to local episode row IDs: the caller's resolver
	 * wins, otherwise fall back to the episodes returned with the series itself
	 * (lets callers like the add-to-library flow open a manual search without
	 * having the series' episode list on hand).
	 */
	function lookupEpisodeIds(seasonNumber: number, episodeNumbers: number[]): string[] | undefined {
		if (resolveEpisodeIds) return resolveEpisodeIds(seasonNumber, episodeNumbers);
		const ids = episodeNumbers
			.map((n) => seriesEpisodeIds[`${seasonNumber}:${n}`])
			.filter((id): id is string => !!id);
		return ids.length > 0 ? ids : undefined;
	}

	type Metadata = {
		title: string;
		tmdbId: number | null;
		imdbId: string | null;
		tvdbId: number | null;
		year: number | null;
		scoringProfileId: string | null;
		episodeCount: number | null;
	};

	let loading = $state(false);
	let error = $state<string | null>(null);
	let meta = $state<Metadata | null>(null);
	/** `season:episode` -> episode row ID, from the loaded series (TV only). */
	let seriesEpisodeIds: Record<string, string> = {};

	// Tracks which movie/series metadata is currently loaded so an unrelated
	// re-render while the modal is open (e.g. background download counters
	// updating elsewhere on the page) can't reset loading/meta and discard
	// the already-open InteractiveSearchModal's in-progress search results.
	let loadedKey: string | null = null;

	$effect(() => {
		if (!open) {
			loadedKey = null;
			return;
		}

		const key = movieId ? `movie:${movieId}` : seriesId ? `series:${seriesId}` : null;
		if (!key || key === loadedKey) return;
		loadedKey = key;

		loading = true;
		error = null;
		meta = null;
		seriesEpisodeIds = {};
		void (async () => {
			try {
				if (movieId) {
					const res = (await getMovie(movieId)) as {
						success: boolean;
						error?: string;
						movie?: {
							title: string;
							tmdbId: number;
							imdbId: string | null;
							year: number | null;
							scoringProfileId: string | null;
						};
					};
					if (res.success && res.movie) {
						meta = {
							title: res.movie.title,
							tmdbId: res.movie.tmdbId,
							imdbId: res.movie.imdbId ?? null,
							tvdbId: null,
							year: res.movie.year ?? null,
							scoringProfileId: res.movie.scoringProfileId ?? null,
							episodeCount: null
						};
					} else {
						error = res.error || m.errors_loadMovie();
					}
				} else if (seriesId) {
					const res = (await getSeries(seriesId)) as {
						success: boolean;
						error?: string;
						series?: {
							title: string;
							tmdbId: number;
							imdbId: string | null;
							tvdbId: number | null;
							year: number | null;
							scoringProfileId: string | null;
							episodeCount: number | null;
							seasons?: Array<{
								episodes?: Array<{ id: string; seasonNumber: number; episodeNumber: number }>;
							}>;
						};
					};
					if (res.success && res.series) {
						const episodeIds: Record<string, string> = {};
						for (const s of res.series.seasons ?? []) {
							for (const ep of s.episodes ?? []) {
								episodeIds[`${ep.seasonNumber}:${ep.episodeNumber}`] = ep.id;
							}
						}
						seriesEpisodeIds = episodeIds;
						meta = {
							title: res.series.title,
							tmdbId: res.series.tmdbId,
							imdbId: res.series.imdbId ?? null,
							tvdbId: res.series.tvdbId ?? null,
							year: res.series.year ?? null,
							scoringProfileId: res.series.scoringProfileId ?? null,
							episodeCount: res.series.episodeCount ?? null
						};
					} else {
						error = res.error || m.errors_loadSeries();
					}
				} else {
					error = m.errors_noMediaId();
				}
			} catch (e) {
				error = e instanceof Error ? e.message : m.errors_loadMedia();
			} finally {
				loading = false;
			}
		})();
	});

	type AcquisitionProtocol = 'default' | 'torrent' | 'debrid';

	/** A grab refused as another title, waiting for the user's word on it. */
	let mismatch = $state<{
		release: Release;
		reason: string;
		answer: (confirmed: boolean) => void;
	} | null>(null);

	function confirmMismatch(release: Release, reason: string): Promise<boolean> {
		mismatch?.answer(false);
		return new Promise((resolve) => {
			mismatch = {
				release,
				reason,
				answer: (confirmed) => {
					mismatch = null;
					resolve(confirmed);
				}
			};
		});
	}

	$effect(() => {
		if (!open) mismatch?.answer(false);
	});

	async function handleGrab(
		release: Release,
		streaming?: boolean,
		acquisitionProtocol: AcquisitionProtocol = 'default',
		identityConfirmed = false
	): Promise<{ success: boolean; cancelled?: boolean; error?: string; errorCode?: string }> {
		try {
			const result = await grabRelease({
				// The search API redacts absent URLs to null; the grab schema
				// accepts null defensively but its inferred type is string|undefined.
				guid: release.guid ?? undefined,
				downloadUrl: release.downloadUrl ?? undefined,
				magnetUrl: release.magnetUrl ?? undefined,
				infoHash: release.infoHash,
				title: release.title,
				indexerId: release.indexerId,
				indexerName: release.indexerName,
				protocol: release.protocol,
				size: release.size,
				publishDate:
					release.publishDate instanceof Date
						? release.publishDate.toISOString()
						: release.publishDate,
				minimumRatio: release.torrent?.minimumRatio,
				minimumSeedTime: release.torrent?.minimumSeedTime,
				...(movieId
					? { movieId, mediaType: 'movie' as const }
					: (() => {
							const target = resolveTvTarget(release);
							return {
								seriesId: seriesId!,
								mediaType: 'tv' as const,
								seasonNumber: target.seasonNumber,
								...(target.episodeIds?.length ? { episodeIds: target.episodeIds } : {})
							};
						})()),
				streamUsenet: streaming && release.protocol === 'usenet',
				commentsUrl: release.commentsUrl,
				acquisitionProtocol,
				...(identityConfirmed ? { identityConfirmed } : {})
			});
			return { success: result.success, error: result.error, errorCode: result.errorCode };
		} catch (e) {
			if (
				!identityConfirmed &&
				e instanceof ApiError &&
				(e.response as GrabResponse).rejectionType === 'identity_mismatch'
			) {
				return (await confirmMismatch(release, e.message))
					? handleGrab(release, streaming, acquisitionProtocol, true)
					: { success: false, cancelled: true };
			}
			return {
				success: false,
				error: e instanceof Error ? e.message : m.toast_library_movieDetail_failedToGrab()
			};
		}
	}
</script>

{#if loading}
	<div class="modal-open modal">
		<div class="modal-box flex items-center justify-center py-16">
			<RefreshCw class="h-6 w-6 animate-spin text-base-content/60" />
		</div>
	</div>
{:else if error}
	<div class="modal-open modal">
		<div class="modal-box">
			<div class="flex flex-col items-center gap-3 py-8 text-center">
				<AlertTriangle class="h-8 w-8 text-error" />
				<p class="text-sm text-error">{error}</p>
				<button class="btn btn-ghost btn-sm" onclick={onClose}>{m.action_close()}</button>
			</div>
		</div>
		<button
			type="button"
			class="modal-backdrop cursor-default border-none bg-black/50"
			onclick={onClose}
			aria-label={m.ui_modal_closeModal()}
		></button>
	</div>
{:else if meta}
	<InteractiveSearchModal
		{open}
		title={meta.title}
		tmdbId={meta.tmdbId ?? undefined}
		imdbId={meta.imdbId ?? undefined}
		tvdbId={meta.tvdbId ?? undefined}
		expectedEpisodeCount={meta.episodeCount ?? undefined}
		year={meta.year ?? undefined}
		mediaType={movieId ? 'movie' : 'tv'}
		{movieId}
		{seriesId}
		scoringProfileId={meta.scoringProfileId ?? undefined}
		{season}
		{episode}
		{searchMode}
		{onClose}
		onGrab={handleGrab}
	/>
{/if}

{#if open && mismatch}
	<ConfirmationModal
		open
		title={m.search_identityMismatch_title()}
		message={mismatch.reason}
		confirmLabel={m.search_identityMismatch_confirm()}
		confirmVariant="warning"
		onConfirm={() => mismatch?.answer(true)}
		onCancel={() => mismatch?.answer(false)}
	>
		<p class="text-sm break-all text-base-content/70">{mismatch.release.title}</p>
		<p class="py-2 text-sm">{m.search_identityMismatch_hint()}</p>
	</ConfirmationModal>
{/if}
