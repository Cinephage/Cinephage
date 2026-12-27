<script lang="ts">
	import { translatedRefusal } from './failure-reason.js';
	import { withBase } from '#lib/paths.js';
	import * as m from '#lib/paraglide/messages.js';
	import { Loader2, ChevronDown, Clapperboard, EighthNotes, Info, X, Check } from '@lucide/svelte';
	import { SvelteMap, SvelteSet } from 'svelte/reactivity';
	import ModalWrapper from '#lib/components/ui/modal/ModalWrapper.svelte';
	import TmdbImage from '#lib/components/tmdb/TmdbImage.svelte';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import {
		createRequest,
		getRequestCounts,
		getRequestMediaStatus,
		type RequestCountResponse,
		type RequestEpisodeEntry,
		type RequestMediaStatus
	} from '#lib/api/requests.js';
	import { getTmdb } from '#lib/api/discover.js';
	import { DESIRED_QUALITY_LABELS, type DesiredQuality } from '#lib/types/library.js';
	import { effectiveResolutions } from '#lib/shared/best-file.js';
	import QuotaSummary from './QuotaSummary.svelte';

	interface Props {
		open: boolean;
		/** Discover pages use 'tv'; the request API uses 'series'. */
		mediaType: 'movie' | 'tv' | 'music';
		tmdbId?: number;
		/** Release-group id for a music request. */
		mbid?: string;
		/** Stands in for `mbid` on a Deezer page. */
		deezerAlbumId?: string;
		title: string;
		year?: number | null;
		posterPath?: string | null;
		coverUrl?: string | null;
		onClose: () => void;
		/** Called after the request is accepted (pending or auto-approved). */
		onSuccess?: () => void;
	}

	let {
		open,
		mediaType,
		tmdbId,
		mbid,
		deezerAlbumId,
		title,
		year,
		posterPath,
		coverUrl,
		onClose,
		onSuccess
	}: Props = $props();

	const isSeries = $derived(mediaType === 'tv');
	const isMusic = $derived(mediaType === 'music');
	let coverFailed = $state(false);

	let loading = $state(false);
	let submitting = $state(false);
	let counts = $state<RequestCountResponse | null>(null);

	interface SeasonInfo {
		seasonNumber: number;
		episodeCount: number;
		episodes: Array<{ episodeNumber: number; name: string; airDate: string | null }>;
		episodesLoaded: boolean;
	}

	let seasons = $state<SeasonInfo[]>([]);
	let expanded = new SvelteSet<number>();
	let selectedSeasons = new SvelteSet<number>();
	let selectedEpisodes = new SvelteMap<number, SvelteSet<number>>();
	let mediaStatus = $state<RequestMediaStatus | null>(null);
	/** '' = no pick: approval uses the library's profile, then the default. */
	let selectedProfileId = $state('');
	/** Write a temporary .strm on approval so it plays while downloading (opt-in). */
	let streamNow = $state(false);

	// Approval leaves the quality settings of a title that is in the library alone.
	let offersQuality = $derived(!isMusic && !mediaStatus?.inLibrary);
	// Video requests only; empty when the admin offers no choice.
	let selectableProfiles = $derived(offersQuality ? (counts?.selectableProfiles ?? []) : []);
	let selectedProfile = $derived(selectableProfiles.find((p) => p.id === selectedProfileId));

	/** '' = no pick: the profile decides. */
	let selectedResolution = $state<DesiredQuality | ''>('');
	// Only what the picked profile allows: another one would have no effect.
	let selectableResolutions = $derived(
		effectiveResolutions(
			offersQuality ? counts?.selectableResolutions : [],
			selectedProfile?.minResolution,
			selectedProfile?.maxResolution
		) as DesiredQuality[]
	);
	let resolution = $derived(
		selectableResolutions.find((candidate) => candidate === selectedResolution)
	);

	function resolutionRange(profile: {
		minResolution: string | null;
		maxResolution: string | null;
	}) {
		const any = m.requests_profileResolutionAny();
		if (!profile.minResolution && !profile.maxResolution) return any;
		if (profile.minResolution === profile.maxResolution) return profile.minResolution ?? any;
		return `${profile.minResolution ?? any} – ${profile.maxResolution ?? any}`;
	}

	// A checked season requests the whole season; picking episodes requests
	// them individually. Picking a season clears its episode picks.
	let selectedEpisodeCount = $derived(
		[...selectedEpisodes.entries()].reduce((sum, [, eps]) => sum + eps.size, 0)
	);
	let selectedSeasonCount = $derived(selectedSeasons.size);
	let hasSelection = $derived(
		isMusic || !isSeries || selectedSeasonCount > 0 || selectedEpisodeCount > 0
	);

	// Locked rows: covered by an active request (duplicates are cross-user),
	// already on disk or already monitored. Locks are visible reasons, never
	// silent dims.
	let requestedSeasons = $derived(
		new Set(mediaStatus?.activeScopes?.flatMap((s) => s.seasons) ?? [])
	);
	let requestedEpisodes = $derived(
		new Set(
			mediaStatus?.activeScopes?.flatMap((s) =>
				s.episodes.map((e) => `${e.seasonNumber}x${e.episodeNumber}`)
			) ?? []
		)
	);
	let availableEpisodes = $derived(new Set(mediaStatus?.availableEpisodes ?? []));
	let monitoredEpisodes = $derived(new Set(mediaStatus?.monitoredEpisodes ?? []));
	let completeSeasons = $derived(new Set(mediaStatus?.completeSeasons ?? []));
	let monitoredSeasons = $derived(new Set(mediaStatus?.monitoredSeasons ?? []));
	// A request for one episode already blocks requesting its whole season.
	let partlyRequestedSeasons = $derived(
		new Set(mediaStatus?.activeScopes?.flatMap((s) => s.episodes.map((e) => e.seasonNumber)) ?? [])
	);

	/** Why the whole season cannot be requested, or null when it can. */
	function seasonLockReason(seasonNumber: number): string | null {
		if (completeSeasons.has(seasonNumber)) return m.requests_lockedAvailable();
		if (monitoredSeasons.has(seasonNumber)) return m.requests_lockedMonitored();
		if (requestedSeasons.has(seasonNumber) || partlyRequestedSeasons.has(seasonNumber)) {
			return m.requests_lockedRequested();
		}
		return null;
	}

	function episodeLocked(seasonNumber: number, episodeNumber: number): string | null {
		const key = `${seasonNumber}x${episodeNumber}`;
		if (availableEpisodes.has(key)) return m.requests_lockedAvailable();
		if (monitoredEpisodes.has(key)) return m.requests_lockedMonitored();
		if (requestedSeasons.has(seasonNumber) || requestedEpisodes.has(key)) {
			return m.requests_lockedRequested();
		}
		return null;
	}

	function isUnaired(airDate: string | null): boolean {
		return !!airDate && new Date(airDate).getTime() > Date.now();
	}

	function seasonUnairedCount(season: SeasonInfo): number {
		if (!season.episodesLoaded) return 0;
		return season.episodes.filter((e) => e.episodeNumber > 0 && isUnaired(e.airDate)).length;
	}

	let autoApproveEffective = $derived(
		counts?.autoApprove
			? isMusic
				? counts.autoApprove.music
				: isSeries
					? counts.autoApprove.series
					: counts.autoApprove.movie
			: false
	);

	let quotaExceeded = $derived.by(() => {
		if (!counts || submitting) return false;
		if (isMusic) return counts.quota.music.restricted;
		if (!isSeries) return counts.quota.movie.restricted;
		const tv = counts.quota.tv;
		if (tv.limit === null) return false;
		const unit = counts.tvQuotaUnit ?? 'episodes';
		// Mirror the server's unit math exactly: whole seasons count their
		// episode totals under 'episodes'; seasons touched by episode picks
		// count under 'seasons'.
		const seasonTotals = [...selectedSeasons].reduce(
			(sum, s) => sum + (seasons.find((info) => info.seasonNumber === s)?.episodeCount ?? 0),
			0
		);
		const needed =
			unit === 'seasons'
				? new Set([...selectedSeasons, ...selectedEpisodes.keys()]).size
				: selectedEpisodeCount + seasonTotals;
		return needed > (tv.remaining ?? 0);
	});

	$effect(() => {
		if (open) {
			void load();
		} else {
			selectedSeasons.clear();
			selectedEpisodes.clear();
			expanded.clear();
			selectedProfileId = '';
			selectedResolution = '';
			streamNow = false;
		}
	});

	async function load() {
		loading = true;
		try {
			const countsPromise = getRequestCounts();
			if (isMusic) {
				counts = await countsPromise;
				return;
			}
			const statusPromise = getRequestMediaStatus(isSeries ? 'series' : 'movie', tmdbId as number);
			if (isSeries) {
				const details = (await getTmdb(`tv/${tmdbId}`)) as {
					seasons?: Array<{ season_number: number; episode_count?: number }>;
				};
				seasons = (details.seasons ?? [])
					.filter((s) => s.season_number > 0 && (s.episode_count ?? 0) > 0)
					.map((s): SeasonInfo => ({
						seasonNumber: s.season_number,
						episodeCount: s.episode_count ?? 0,
						episodes: [],
						episodesLoaded: false
					}));
			}
			[mediaStatus, counts] = await Promise.all([statusPromise, countsPromise]);
		} catch {
			toasts.error(m.requests_errorLoad());
		} finally {
			loading = false;
		}
	}

	async function toggleExpanded(seasonNumber: number) {
		if (expanded.has(seasonNumber)) {
			expanded.delete(seasonNumber);
			return;
		}
		expanded.add(seasonNumber);
		const season = seasons.find((s) => s.seasonNumber === seasonNumber);
		if (season && !season.episodesLoaded) {
			try {
				const detail = (await getTmdb(`tv/${tmdbId}/season/${seasonNumber}`)) as {
					episodes?: Array<{ episode_number: number; name?: string; air_date?: string | null }>;
				};
				season.episodes = (detail.episodes ?? []).map((e) => ({
					episodeNumber: e.episode_number,
					name: e.name ?? '',
					airDate: e.air_date ?? null
				}));
				season.episodesLoaded = true;
				seasons = [...seasons];
			} catch {
				toasts.error(m.requests_errorLoad());
			}
		}
	}

	function toggleSeason(seasonNumber: number) {
		if (seasonLockReason(seasonNumber)) return;
		if (selectedSeasons.has(seasonNumber)) {
			selectedSeasons.delete(seasonNumber);
		} else {
			selectedSeasons.add(seasonNumber);
			selectedEpisodes.delete(seasonNumber);
		}
	}

	function toggleEpisode(seasonNumber: number, episodeNumber: number) {
		const forSeason = selectedEpisodes.get(seasonNumber) ?? new SvelteSet<number>();
		if (forSeason.has(episodeNumber)) {
			forSeason.delete(episodeNumber);
		} else {
			forSeason.add(episodeNumber);
		}
		if (forSeason.size === 0) {
			selectedEpisodes.delete(seasonNumber);
		} else {
			selectedEpisodes.set(seasonNumber, forSeason);
		}
	}

	function selectAllSeasons() {
		selectedSeasons.clear();
		for (const s of seasons) {
			if (!seasonLockReason(s.seasonNumber)) selectedSeasons.add(s.seasonNumber);
		}
		selectedEpisodes.clear();
	}

	function seasonEpisodeCount(season: SeasonInfo): number {
		return season.episodeCount || season.episodes.length;
	}

	function errorMessage(code: unknown, fallback: string): string {
		switch (code) {
			case 'cooldown':
				return m.requests_errorCooldown();
			case 'movie_quota':
				return m.requests_errorQuotaMovie();
			case 'tv_quota':
				return m.requests_errorQuotaTv();
			case 'music_quota':
				return m.requests_errorQuotaMusic();
			case 'duplicate_request':
				return m.requests_errorDuplicate();
			case 'blocked_media':
				return m.requests_errorBlocked();
			case 'already_available':
				return m.requests_errorAvailable();
			case 'already_in_library':
				return m.requests_errorInLibrary();
			case 'requests_disabled':
				return m.requests_errorDisabledGlobal();
			case 'requesting_disabled':
				return m.requests_errorDisabledAccount();
			case 'banned':
				return m.requests_errorBanned();
			case 'invalid_scope':
				return m.requests_errorScope();
			case 'not_listed':
				return m.requests_errorNotListed();
			case 'ordering_unresolved':
				return m.requests_errorOrdering();
			case 'refresh_running':
				return m.requests_errorRefreshing();
			case 'profile_not_allowed':
				return m.requests_errorProfileNotAllowed();
			case 'invalid_profile':
				return m.requests_errorProfileInvalid();
			case 'resolution_not_allowed':
				return m.requests_errorResolutionNotAllowed();
			case 'invalid_resolution':
				return m.requests_errorResolutionInvalid();
			default:
				return fallback;
		}
	}

	function buildVideoPayload(): Extract<
		Parameters<typeof createRequest>[0],
		{ mediaType: 'movie' | 'series' }
	> {
		const payload = {
			mediaType: isSeries ? ('series' as const) : ('movie' as const),
			tmdbId: tmdbId as number,
			seasons: undefined as number[] | undefined,
			episodes: undefined as RequestEpisodeEntry[] | undefined,
			scoringProfileId: selectedProfile ? selectedProfile.id : undefined,
			desiredResolution: resolution,
			streamNow: streamNow ? true : undefined
		};
		if (isSeries) {
			if (selectedSeasonCount > 0) {
				payload.seasons = [...selectedSeasons].sort((a, b) => a - b);
			}
			if (selectedEpisodeCount > 0) {
				payload.episodes = [...selectedEpisodes.entries()].flatMap(([seasonNumber, eps]) =>
					[...eps]
						.sort((a, b) => a - b)
						.map((episodeNumber): RequestEpisodeEntry => ({ seasonNumber, episodeNumber }))
				);
			}
		}
		return payload;
	}

	async function submit() {
		submitting = true;
		try {
			const created = isMusic
				? await createRequest({ mediaType: 'music', mbid, deezerAlbumId })
				: await createRequest(buildVideoPayload());
			// Approved at once, and the approval could not be carried out.
			const refusal = created.status === 'failed' ? translatedRefusal(created.failureReason) : null;
			if (refusal) {
				toasts.error(refusal);
			} else {
				toasts.success(
					created.status === 'fulfilled'
						? m.requests_successAvailable({ title })
						: m.requests_success({ title })
				);
			}
			onSuccess?.();
			onClose();
		} catch (error) {
			const apiError = error as { response?: { code?: unknown }; message?: string };
			toasts.error(
				errorMessage(apiError.response?.code, apiError.message ?? m.requests_errorGeneric())
			);
		} finally {
			submitting = false;
		}
	}
</script>

<ModalWrapper {open} {onClose} maxWidth="lg">
	<div class="mb-4 flex items-start gap-3.5">
		<div class="w-14 shrink-0 overflow-hidden rounded-lg shadow-md">
			{#if isMusic}
				{#if coverUrl && !coverFailed}
					<img
						src={withBase(coverUrl)}
						alt={title}
						class="aspect-square w-full object-cover"
						onerror={() => (coverFailed = true)}
					/>
				{:else}
					<div class="flex aspect-square w-full items-center justify-center bg-base-content/[0.06]">
						<EighthNotes class="h-5 w-5 text-base-content/30" />
					</div>
				{/if}
			{:else}
				<TmdbImage path={posterPath ?? null} size="w92" alt={title} class="aspect-2/3 w-full" />
			{/if}
		</div>
		<div class="min-w-0 flex-1 pt-0.5">
			<h3 class="text-lg leading-tight font-semibold">
				{isMusic
					? m.requests_modalTitleAlbum()
					: isSeries
						? m.requests_modalTitleSeries()
						: m.requests_modalTitleMovie()}
			</h3>
			<p class="mt-0.5 truncate text-sm text-base-content/60">
				{title}{year ? ` · ${year}` : ''}
			</p>
		</div>
		<button
			type="button"
			class="btn btn-circle btn-ghost btn-sm"
			onclick={onClose}
			aria-label={m.action_close()}
		>
			<X class="h-4 w-4" />
		</button>
	</div>

	{#if loading}
		<div class="flex items-center justify-center py-10">
			<Loader2 class="h-6 w-6 animate-spin text-base-content/40" />
		</div>
	{:else}
		<div class="flex flex-col gap-4">
			{#if autoApproveEffective}
				<div class="flex items-center gap-2 rounded-xl bg-info/10 px-3.5 py-2.5 text-sm text-info">
					<Info class="h-4 w-4 shrink-0" />
					{m.requests_autoApproveBanner()}
				</div>
			{/if}

			{#if isSeries}
				<div class="flex items-center justify-between">
					<h4 class="text-sm font-semibold">{m.requests_selectSeasons()}</h4>
					<button type="button" class="btn btn-ghost btn-xs" onclick={selectAllSeasons}>
						{m.requests_selectAllSeasons()}
					</button>
				</div>

				{#if seasons.length === 0}
					<div
						class="rounded-xl border border-dashed border-base-content/15 py-8 text-center text-sm text-base-content/50"
					>
						{m.requests_noSeasons()}
					</div>
				{:else}
					<div class="-mx-1 max-h-72 space-y-1.5 overflow-y-auto px-1">
						{#each seasons as season (season.seasonNumber)}
							{const seasonSelected = $derived(selectedSeasons.has(season.seasonNumber))}
							{const pickedForSeason = $derived(
								selectedEpisodes.get(season.seasonNumber)?.size ?? 0
							)}
							{const lockedBecause = $derived(seasonLockReason(season.seasonNumber))}
							{const unairedCount = $derived(seasonUnairedCount(season))}
							<div
								class="rounded-xl border transition-colors {seasonSelected
									? 'border-primary/40 bg-primary/5'
									: 'border-base-content/10'}"
							>
								<div class="flex items-center gap-2.5 px-3 py-2.5">
									<input
										type="checkbox"
										class="checkbox checkbox-sm checkbox-primary {seasonSelected
											? ''
											: 'opacity-70'}"
										checked={seasonSelected}
										indeterminate={!seasonSelected && pickedForSeason > 0}
										disabled={!!lockedBecause}
										onchange={() => toggleSeason(season.seasonNumber)}
										aria-label={m.requests_seasonNumber({ number: season.seasonNumber })}
									/>
									<button
										type="button"
										class="flex flex-1 items-center justify-between gap-2 text-left"
										onclick={() => toggleExpanded(season.seasonNumber)}
									>
										<span class="text-sm font-medium" title={lockedBecause ?? undefined}>
											{m.requests_seasonNumber({ number: season.seasonNumber })}
											<span class="ml-1.5 font-normal text-base-content/45">
												{m.requests_episodeCount({ count: seasonEpisodeCount(season) })}
											</span>
											{#if lockedBecause}
												<span class="ml-1.5 text-xs font-normal text-base-content/40">
													({lockedBecause})
												</span>
											{/if}
											{#if unairedCount > 0}
												<span class="ml-1.5 text-xs font-normal text-base-content/40">
													({m.requests_unairedCount({ count: unairedCount })})
												</span>
											{/if}
										</span>
										<span class="flex items-center gap-2">
											{#if seasonSelected}
												<span
													class="flex h-5 w-5 items-center justify-center rounded-full bg-primary text-primary-content"
												>
													<Check class="h-3 w-3" strokeWidth={3} />
												</span>
											{:else if pickedForSeason > 0}
												<span
													class="rounded-full bg-secondary/15 px-2 py-0.5 text-xs font-medium text-secondary"
												>
													{pickedForSeason}
												</span>
											{/if}
											<ChevronDown
												class="h-4 w-4 text-base-content/35 transition-transform {expanded.has(
													season.seasonNumber
												)
													? ''
													: '-rotate-90'}"
											/>
										</span>
									</button>
								</div>
								{#if expanded.has(season.seasonNumber)}
									<div class="flex flex-wrap gap-1.5 px-3.5 pb-3">
										{#each season.episodes as episode (episode.episodeNumber)}
											{#if episode.episodeNumber > 0}
												{const episodeSelected = $derived(
													seasonSelected ||
														selectedEpisodes.get(season.seasonNumber)?.has(episode.episodeNumber)
												)}
												{const lockReason = $derived(
													episodeLocked(season.seasonNumber, episode.episodeNumber)
												)}
												{const unaired = $derived(isUnaired(episode.airDate))}
												<button
													type="button"
													class={[
														`h-7 min-w-9 rounded-lg border px-1.5 text-xs font-medium transition-colors ${
															episodeSelected
																? 'border-primary bg-primary text-primary-content'
																: lockReason
																	? 'border-base-content/10 text-base-content/35'
																	: unaired
																		? 'border-dashed border-base-content/25 text-base-content/60 hover:border-primary/50 hover:text-base-content'
																		: 'border-base-content/15 text-base-content/70 hover:border-primary/50 hover:text-base-content'
														}`,
														{ 'opacity-45': seasonSelected || !!lockReason }
													]}
													disabled={seasonSelected || !!lockReason}
													onclick={() => toggleEpisode(season.seasonNumber, episode.episodeNumber)}
													title={lockReason
														? lockReason
														: unaired
															? m.requests_unairedCount({ count: 1 })
															: episode.name || undefined}
												>
													{episode.episodeNumber}
												</button>
											{/if}
										{/each}
									</div>
								{/if}
							</div>
						{/each}
					</div>
				{/if}
			{/if}

			{#if selectableProfiles.length > 0}
				<div>
					<label class="mb-1.5 block text-sm font-semibold" for="request-profile">
						{m.requests_profileTitle()}
					</label>
					<select
						id="request-profile"
						class="select-bordered select w-full select-sm"
						bind:value={selectedProfileId}
					>
						<option value="">{m.requests_profileDefault()}</option>
						{#each selectableProfiles as profile (profile.id)}
							<option value={profile.id}>{profile.name}</option>
						{/each}
					</select>
					<p class="mt-1.5 text-xs text-base-content/50">
						{#if selectedProfile}
							{m.requests_profileResolution({ range: resolutionRange(selectedProfile) })}
							{#if selectedProfile.description}
								· {selectedProfile.description}
							{/if}
						{:else}
							{m.requests_profileDefaultHint()}
						{/if}
					</p>
				</div>
			{/if}

			{#if selectableResolutions.length > 0}
				<div>
					<label class="mb-1.5 block text-sm font-semibold" for="request-resolution">
						{m.library_resolution()}
					</label>
					<select
						id="request-resolution"
						class="select-bordered select w-full select-sm"
						bind:value={selectedResolution}
					>
						<option value="">{m.library_resolutionAny()}</option>
						{#each selectableResolutions as option (option)}
							<option value={option}>{DESIRED_QUALITY_LABELS[option]}</option>
						{/each}
					</select>
					{#if resolution}
						<p class="mt-1.5 text-xs text-base-content/50">{m.library_resolutionHint()}</p>
					{/if}
				</div>
			{/if}

			{#if !isMusic && counts?.maxResolution}
				<p class="text-xs text-base-content/50">
					{m.requests_maxResolution({ resolution: counts.maxResolution })}
				</p>
			{/if}

			{#if !isMusic && counts?.streamAvailable}
				<label
					class="flex cursor-pointer items-start gap-3 rounded-xl border border-base-content/10 bg-base-200/40 px-4 py-3"
				>
					<input
						type="checkbox"
						class="checkbox mt-0.5 checkbox-sm checkbox-primary"
						bind:checked={streamNow}
					/>
					<span class="min-w-0">
						<span class="block text-sm font-semibold">{m.stream_while_download()}</span>
						<span class="mt-0.5 block text-xs text-base-content/55">
							{m.stream_while_download_hint()}
						</span>
					</span>
				</label>
			{/if}

			{#if counts}
				<div class="grid gap-2 sm:grid-cols-2">
					{#if isMusic}
						<QuotaSummary quota={counts.quota.music} type="music" />
					{:else}
						<QuotaSummary quota={counts.quota.movie} type="movie" />
						{#if isSeries}
							<QuotaSummary quota={counts.quota.tv} type="tv" />
						{/if}
					{/if}
				</div>
			{/if}

			{#if quotaExceeded}
				<div class="rounded-xl bg-error/10 px-3.5 py-2.5 text-sm text-error">
					{m.requests_quotaBlocked()}
				</div>
			{/if}
		</div>
	{/if}

	<div class="modal-action mt-5 border-t border-base-300/70 pt-4">
		<button type="button" class="btn btn-ghost btn-sm" onclick={onClose}>
			{m.action_cancel()}
		</button>
		<button
			type="button"
			class="btn gap-1.5 btn-primary btn-sm"
			disabled={submitting ||
				loading ||
				!hasSelection ||
				quotaExceeded ||
				(isMusic && !mbid && !deezerAlbumId)}
			onclick={submit}
		>
			{#if submitting}
				<Loader2 class="h-4 w-4 animate-spin" />
				{m.requests_requesting()}
			{:else if isMusic}
				<EighthNotes class="h-4 w-4" />
				{m.requests_requestAlbum()}
			{:else if !isSeries}
				<Clapperboard class="h-4 w-4" />
				{m.requests_requestMovie()}
			{:else if selectedSeasonCount > 0 && selectedEpisodeCount === 0}
				{m.requests_requestSeasons({ count: selectedSeasonCount })}
			{:else if selectedEpisodeCount > 0}
				{m.requests_requestEpisodes({ count: selectedEpisodeCount + selectedSeasonCount })}
			{:else}
				{m.requests_selectFirst()}
			{/if}
		</button>
	</div>
</ModalWrapper>
