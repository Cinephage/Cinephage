import { approvalContext, type ApprovalSettings } from './approval.js';
import { qualityFilter } from '#lib/server/quality/index.js';
import { db } from '#lib/server/db/index.js';
import {
	requests,
	movies,
	series,
	movieFiles,
	albums,
	scoringProfiles,
	user
} from '#lib/server/db/schema.js';
import { and, desc, eq, gt, inArray, isNotNull, isNull, ne, or, sql } from 'drizzle-orm';
import {
	fetchMovieDetails,
	fetchSeriesDetails,
	triggerMovieSearch,
	triggerSeriesSearch
} from '#lib/server/library/LibraryAddService.js';
import { addMovieToLibrary } from '#lib/server/library/add/add-movie.js';
import { addSeriesToLibrary } from '#lib/server/library/add/add-series.js';
import { resolveDefaultRootFolderId } from '#lib/server/library/default-root-folder.js';
import { blockedMediaService } from '#lib/server/blocked-media/service.js';
import { addAlbumFromDeezer, addAlbumFromReleaseGroup } from '#lib/server/music/add-album.js';
import { matchStoredAlbum, storedAlbums } from '#lib/server/music/album-identity.js';
import { catalogAlbum } from '#lib/server/music/deezerCatalogAlbum.js';
import { requestedAlbums } from './music-request-match.js';
import { musicBrainz } from '#lib/server/music/musicbrainz.js';
import { releaseGroupCoverUrl } from '#lib/music/cover-art.js';
import { effectiveBuckets } from '#lib/server/quality/buckets.js';
import { resolveMovieMultiQuality } from '#lib/server/quality/movie-buckets.js';
import { isLikelyAnimeMedia } from '#lib/shared/anime-classification.js';
import { DESIRED_QUALITIES, isAboveResolution, type DesiredQuality } from '#lib/types/library.js';
import { getRequestSettingsService, type RequestSettings } from './RequestSettingsService.js';
import { getUserRequestSettingsService } from './UserRequestSettingsService.js';
import { getRequestNotificationService } from './RequestNotificationService.js';
import {
	createEpisodePlaceholders,
	createMoviePlaceholder,
	removeEpisodePlaceholders,
	removeMoviePlaceholders
} from '#lib/server/streaming/stream-placeholders.js';
import { requestStreamEvents } from './RequestStreamEvents.js';
import { getSeriesLibraryState } from './requestable.js';
import {
	episodesInScope,
	findLibrarySeries,
	loadLibraryEpisodes,
	monitorExactly,
	requireListedEpisodes,
	scopeSeasonNumbers,
	usesDefaultOrdering,
	type LibraryEpisode,
	type LibrarySeries
} from './series-scope.js';
import {
	ACTIVE_REQUEST_STATUSES,
	QUOTA_EXCLUDED_STATUSES,
	TERMINAL_REQUEST_STATUSES,
	RequestError,
	type QuotaStatus,
	type RequestEpisodeEntry,
	type RequestMediaType,
	type RequestScope,
	type RequesterContext,
	type RequestStatus
} from './types.js';
import { createChildLogger } from '#lib/logging/index.js';
import {
	hiddenLibrariesFor,
	isHidden,
	isTmdbTitleHidden,
	visibleRequest,
	type Viewer
} from '#lib/server/library/visibility.js';

const logger = createChildLogger({ module: 'RequestService', logDomain: 'system' });

/** Which requests a list or count covers. */
export interface RequestListFilter {
	requesterId?: string;
	statuses?: RequestStatus[];
	mediaType?: RequestMediaType;
	/** Leaves out what others asked for in the libraries hidden from this account. */
	viewer?: Viewer;
}

export type CreateRequestInput =
	| {
			mediaType: 'movie' | 'series';
			tmdbId: number;
			seasons?: number[];
			episodes?: RequestEpisodeEntry[];
			/** Quality profile to add with; omitted = library/default profile. */
			scoringProfileId?: string;
			/** The only resolution to download; omitted = whatever the profile allows. */
			desiredResolution?: DesiredQuality;
			/** Write a temporary .strm on approval so the title plays while it downloads. */
			streamNow?: boolean;
	  }
	| { mediaType: 'music'; mbid?: string; deezerAlbumId?: string };

/** What a requester may ask for in a movie or series request. */
export interface RequestQualityLimits {
	/** Null: any video profile. */
	profileIds: string[] | null;
	/** Highest first. */
	resolutions: DesiredQuality[];
	/** Nothing above it is downloaded; null = no ceiling. */
	maxResolution: DesiredQuality | null;
}

/** A video quality profile a requester may pick, as the request modal shows it. */
export interface SelectableScoringProfile {
	id: string;
	name: string;
	description: string | null;
	minResolution: string | null;
	maxResolution: string | null;
	isDefault: boolean;
}

interface MusicSnapshot {
	title: string;
	artistName: string;
	year: number | null;
	primaryType: string | null;
	coverUrl: string | null;
	barcode: string | null;
}

/** A MusicBrainz release-group id. */
const MBID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface TmdbSnapshot {
	title: string;
	posterPath: string | null;
	year: number | null;
	/** TMDB season -> episode count, for TV quota estimation at create time. */
	seasonEpisodeCounts: Map<number, number>;
	isAnime: boolean;
}

/**
 * The request workflow authority. Creation/duplicate/quota/cooldown rules
 * live here; approval drives the shared library-add orchestrators
 * (addMovieToLibrary / addSeriesToLibrary) and never touches the download
 * queue or acquisition services directly - searchOnAdd and the monitoring
 * tasks own acquisition end-to-end.
 */
export class RequestService {
	/** Per-user promise chain: serializes creations against double-clicks. */
	private createChains = new Map<string, Promise<unknown>>();

	private async serialized<T>(userId: string, fn: () => Promise<T>): Promise<T> {
		const prior = this.createChains.get(userId) ?? Promise.resolve();
		const next = prior.then(fn, fn);
		this.createChains.set(
			userId,
			next.catch(() => undefined)
		);
		return next;
	}

	// ---------------------------------------------------------------------------
	// Quota
	// ---------------------------------------------------------------------------

	async getQuota(
		requesterId: string,
		role: 'admin' | 'user'
	): Promise<{
		movie: QuotaStatus;
		tv: QuotaStatus;
		music: QuotaStatus;
	}> {
		const settings = await getRequestSettingsService().getRequestSettings();
		const overrides = await getUserRequestSettingsService().getUserRequestSettings(requesterId);

		const compute = async (
			mediaType: RequestMediaType,
			userLimit: number | null,
			userDays: number | null
		): Promise<QuotaStatus> => {
			if (role === 'admin') {
				return { days: null, limit: null, used: 0, remaining: null, restricted: false };
			}
			const global =
				settings.defaultQuotas[
					mediaType === 'movie' ? 'movie' : mediaType === 'series' ? 'tv' : 'music'
				];
			const limit = userLimit ?? global.limit ?? null;
			const days = userDays ?? global.days ?? null;
			const unlimited = limit === null || limit === 0;

			const windowStart = days ? new Date(Date.now() - days * 86_400_000).toISOString() : null;
			const conditions = [
				eq(requests.requestedBy, requesterId),
				eq(requests.mediaType, mediaType),
				eq(requests.ignoreQuota, false)
			];
			if (windowStart) {
				conditions.push(gt(requests.createdAt, windowStart));
			}

			const rows = await db
				.select({
					status: requests.status,
					seasons: requests.seasons,
					episodes: requests.episodes,
					episodeCountSnapshot: requests.episodeCountSnapshot
				})
				.from(requests)
				.where(and(...conditions));

			let used = 0;
			for (const row of rows) {
				if ((QUOTA_EXCLUDED_STATUSES as readonly string[]).includes(row.status)) continue;
				if (mediaType !== 'series') {
					used += 1;
					continue;
				}
				used += this.countTvUnits(
					row.seasons ?? [],
					row.episodes ?? [],
					row.episodeCountSnapshot ?? [],
					settings.tvQuotaUnit
				);
			}

			if (unlimited) {
				return { days, limit: null, used, remaining: null, restricted: false };
			}
			const remaining = Math.max(0, limit - used);
			return { days, limit, used, remaining, restricted: remaining <= 0 };
		};

		return {
			movie: await compute('movie', overrides.movieQuotaLimit, overrides.movieQuotaDays),
			tv: await compute('series', overrides.tvQuotaLimit, overrides.tvQuotaDays),
			music: await compute('music', overrides.musicQuotaLimit, overrides.musicQuotaDays)
		};
	}

	/**
	 * TV quota units for one request. Unit 'episodes' (default): episode
	 * entries count one each, whole-season entries count their (snapshotted)
	 * episode totals. Unit 'seasons': distinct season numbers touched.
	 */
	private countTvUnits(
		seasons: number[],
		episodes: RequestEpisodeEntry[],
		snapshot: { season: number; count: number }[],
		unit: 'episodes' | 'seasons'
	): number {
		if (unit === 'seasons') {
			return new Set([...seasons, ...episodes.map((e) => e.seasonNumber)]).size;
		}
		const snapshotBySeason = new Map(snapshot.map((s) => [s.season, s.count]));
		return episodes.length + seasons.reduce((sum, s) => sum + (snapshotBySeason.get(s) ?? 0), 0);
	}

	/**
	 * The effective auto-approve decision source for a user + media type:
	 * admins always, per-user override next, else the global setting. Used
	 * by create and surfaced through the count endpoint for modal banners.
	 */
	async getEffectiveAutoApprove(
		requesterId: string,
		role: 'admin' | 'user',
		mediaType: RequestMediaType
	): Promise<boolean> {
		if (role === 'admin') return true;
		const settings = await getRequestSettingsService().getRequestSettings();
		const overrides = await getUserRequestSettingsService().getUserRequestSettings(requesterId);
		return (
			overrides.autoApprove ??
			(mediaType === 'movie'
				? settings.autoApprove.movie
				: mediaType === 'series'
					? settings.autoApprove.series
					: settings.autoApprove.music)
		);
	}

	// ---------------------------------------------------------------------------
	// Create
	// ---------------------------------------------------------------------------

	async create(requester: RequesterContext, input: CreateRequestInput) {
		return this.serialized(requester.id, () => this.createUnlocked(requester, input));
	}

	private async createUnlocked(requester: RequesterContext, input: CreateRequestInput) {
		const settings = await getRequestSettingsService().getRequestSettings();

		if (!settings.requestsEnabled) {
			throw new RequestError('requests_disabled', 'Requests are currently disabled', 403);
		}

		if (requester.role !== 'admin') {
			const userSettings = await getUserRequestSettingsService().getUserRequestSettings(
				requester.id
			);
			if (userSettings.requestsDisabled) {
				throw new RequestError(
					'requesting_disabled',
					'Requesting is disabled for this account',
					403
				);
			}
		}

		if (requester.banned) {
			throw new RequestError('banned', 'This account is banned', 403);
		}

		if (input.mediaType === 'music') {
			return this.createMusicUnlocked(requester, input, settings);
		}

		if (
			await blockedMediaService.isBlocked(
				input.tmdbId,
				input.mediaType === 'movie' ? 'movie' : 'tv'
			)
		) {
			throw new RequestError('blocked_media', 'This media is blocked', 403);
		}
		// "Already in the library" would tell that a hidden title is there.
		const hidden = hiddenLibrariesFor(requester);
		if (isTmdbTitleHidden(input.mediaType, input.tmdbId, hidden)) {
			throw new RequestError('blocked_media', 'This media is blocked', 403);
		}

		// --- Scope normalization ---
		const scope = this.normalizeScope(input);
		if (input.mediaType === 'movie' && (scope.seasons.length > 0 || scope.episodes.length > 0)) {
			throw new RequestError('invalid_scope', 'Seasons/episodes are not valid for movies', 400);
		}

		// --- Quality profile choice ---
		const limits = await this.getQualityLimits(requester, settings);
		const scoringProfileId = await this.validateRequestedProfile(
			requester,
			input.scoringProfileId,
			limits
		);
		const desiredResolution = await this.validateRequestedResolution(
			input.desiredResolution,
			scoringProfileId,
			limits
		);

		// --- TMDB snapshot ---
		const snapshot = await this.fetchSnapshot(input.mediaType, input.tmdbId);
		if (input.mediaType === 'series') {
			this.validateScopeAgainstSnapshot(scope, snapshot);
		}

		// --- Cooldown: last declined/expired request for this media (any requester) ---
		if (settings.reRequestCooldownDays > 0) {
			const cutoff = new Date(
				Date.now() - settings.reRequestCooldownDays * 86_400_000
			).toISOString();
			const recentDecline = await db
				.select({ id: requests.id })
				.from(requests)
				.where(
					and(
						eq(requests.mediaType, input.mediaType),
						eq(requests.tmdbId, input.tmdbId),
						inArray(requests.status, ['declined', 'expired']),
						gt(requests.decidedAt, cutoff)
					)
				)
				.limit(1);
			if (recentDecline.length > 0) {
				throw new RequestError(
					'cooldown',
					`This media was recently declined; re-requesting is blocked for ${settings.reRequestCooldownDays} days`,
					403,
					{ cooldownDays: settings.reRequestCooldownDays }
				);
			}
		}

		// --- In-library rules + duplicate scope ---
		const effectiveScope = await this.computeEffectiveScope(
			requester.role,
			input.mediaType,
			input.tmdbId,
			scope
		);

		const activeRequests = await db
			.select({ seasons: requests.seasons, episodes: requests.episodes })
			.from(requests)
			.where(
				and(
					eq(requests.mediaType, input.mediaType),
					eq(requests.tmdbId, input.tmdbId),
					inArray(requests.status, [...ACTIVE_REQUEST_STATUSES])
				)
			);
		if (input.mediaType === 'movie' && activeRequests.length > 0) {
			throw new RequestError('duplicate_request', 'An active request already exists', 409);
		}
		if (input.mediaType === 'series') {
			const overlap = this.findScopeOverlap(
				{ seasons: effectiveScope.seasons, episodes: effectiveScope.episodes },
				activeRequests.map((r) => ({
					seasons: r.seasons ?? [],
					episodes: r.episodes ?? []
				}))
			);
			if (overlap) {
				throw new RequestError(
					'duplicate_request',
					'An active request already covers part of this selection',
					409,
					overlap
				);
			}
		}

		// --- Quota ---
		if (requester.role !== 'admin') {
			const quota = await this.getQuota(requester.id, requester.role);
			if (input.mediaType === 'movie') {
				if (quota.movie.restricted) {
					throw new RequestError('movie_quota', 'Movie request quota exceeded', 403, {
						quota: quota.movie
					});
				}
			} else {
				// Seasons unit counts distinct seasons touched, including those
				// only reached through episode picks - the same definition
				// countTvUnits uses for `used`, so enforcement and accounting
				// cannot diverge.
				const needed =
					settings.tvQuotaUnit === 'seasons'
						? new Set([
								...effectiveScope.seasons,
								...effectiveScope.episodes.map((e) => e.seasonNumber)
							]).size
						: effectiveScope.episodes.length +
							effectiveScope.seasons.reduce(
								(sum, s) => sum + (snapshot.seasonEpisodeCounts.get(s) ?? 0),
								0
							);
				if (quota.tv.remaining !== null && needed > quota.tv.remaining) {
					throw new RequestError('tv_quota', 'TV request quota exceeded', 403, {
						quota: quota.tv,
						needed
					});
				}
			}
		}

		// Last of the checks: it may refresh the series from the metadata source.
		if (input.mediaType === 'series') {
			const show = await findLibrarySeries({ tmdbId: input.tmdbId });
			if (show) await requireListedEpisodes(show, effectiveScope);
		}

		const now = new Date().toISOString();
		const expiresAt =
			settings.pendingTtlDays > 0
				? new Date(Date.now() + settings.pendingTtlDays * 86_400_000).toISOString()
				: null;

		const [created] = await db
			.insert(requests)
			.values({
				mediaType: input.mediaType,
				tmdbId: input.tmdbId,
				title: snapshot.title,
				posterPath: snapshot.posterPath,
				year: snapshot.year,
				status: 'pending',
				seasons: input.mediaType === 'series' ? effectiveScope.seasons : null,
				episodes: input.mediaType === 'series' ? effectiveScope.episodes : null,
				// Snapshot at create: pending whole-season requests must debit
				// TV quota in episode units immediately (approval later refines
				// the counts from the actual episode rows).
				episodeCountSnapshot:
					input.mediaType === 'series'
						? effectiveScope.seasons.map((s) => ({
								season: s,
								count: snapshot.seasonEpisodeCounts.get(s) ?? 0
							}))
						: null,
				requestedBy: requester.id,
				actingUserId: requester.actingUserId ?? null,
				scoringProfileId,
				desiredResolution,
				maxResolution: limits.maxResolution,
				streamNow: input.streamNow === true,
				expiresAt
			})
			.returning();

		requestStreamEvents.emitRefresh({
			requesterId: requester.id,
			requestId: created.id,
			timestamp: now
		});

		// --- Auto-approve ---
		const autoApprove = await this.getEffectiveAutoApprove(
			requester.id,
			requester.role,
			input.mediaType
		);

		if (autoApprove) {
			try {
				return await this.approveInternal(created.id, requester, true);
			} catch (error) {
				// Approval failures leave a durable failed request, never a throw
				// out of create - the request itself was accepted.
				logger.warn(
					{ requestId: created.id, error: error instanceof Error ? error.message : String(error) },
					'[Requests] Auto-approval failed; request left failed'
				);
				return this.getRequest(created.id);
			}
		}

		await getRequestNotificationService().notifyAdmins(
			'request_pending',
			{
				title: snapshot.title,
				mediaType: input.mediaType,
				tmdbId: input.tmdbId,
				posterPath: snapshot.posterPath
			},
			created.id
		);

		return this.getRequest(created.id);
	}

	private async createMusicUnlocked(
		requester: RequesterContext,
		ref: { mbid?: string; deezerAlbumId?: string },
		settings: RequestSettings
	) {
		const releaseGroupMbid = ref.mbid?.trim() || null;
		const deezerAlbumId = releaseGroupMbid ? null : ref.deezerAlbumId?.trim() || null;
		if (releaseGroupMbid ? !MBID_PATTERN.test(releaseGroupMbid) : !deezerAlbumId) {
			throw new RequestError('invalid_scope', 'A release-group or album id is required', 400);
		}

		let snapshot: MusicSnapshot;
		try {
			snapshot = releaseGroupMbid
				? await this.fetchMusicSnapshot(releaseGroupMbid)
				: await this.fetchCatalogSnapshot(deezerAlbumId!);
		} catch {
			throw new RequestError('not_found', 'Album not found', 404);
		}

		// By id, then by name: the same album may be asked for from either provider.
		const identity = {
			mbid: releaseGroupMbid,
			deezerId: deezerAlbumId,
			barcode: snapshot.barcode,
			title: snapshot.title,
			artist: snapshot.artistName,
			primaryType: snapshot.primaryType
		};

		// Cooldown: a recently declined/expired request for the same album.
		if (settings.reRequestCooldownDays > 0) {
			const cutoff = new Date(
				Date.now() - settings.reRequestCooldownDays * 86_400_000
			).toISOString();
			const recent = requestedAlbums(['declined', 'expired']).filter(
				(row) => (row.decidedAt ?? '') > cutoff
			);
			if (matchStoredAlbum(recent, identity)) {
				throw new RequestError(
					'cooldown',
					`This album was recently declined; re-requesting is blocked for ${settings.reRequestCooldownDays} days`,
					403,
					{ cooldownDays: settings.reRequestCooldownDays }
				);
			}
		}

		const album = matchStoredAlbum(storedAlbums(), identity);
		if (album && isHidden('album', album.id, hiddenLibrariesFor(requester))) {
			throw new RequestError('blocked_media', 'This media is blocked', 403);
		}
		if (album?.hasFile) {
			throw new RequestError('already_available', 'Album is already in the library', 409);
		}
		if (album) {
			const [row] = await db
				.select({ monitored: albums.monitored })
				.from(albums)
				.where(eq(albums.id, album.id))
				.limit(1);
			if (row?.monitored) {
				throw new RequestError(
					'already_in_library',
					'Album is already in the library and monitored',
					409
				);
			}
		}

		if (matchStoredAlbum(requestedAlbums(ACTIVE_REQUEST_STATUSES), identity)) {
			throw new RequestError('duplicate_request', 'An active request already exists', 409);
		}

		if (requester.role !== 'admin') {
			const quota = await this.getQuota(requester.id, requester.role);
			if (quota.music.restricted) {
				throw new RequestError('music_quota', 'Music request quota exceeded', 403, {
					quota: quota.music
				});
			}
		}

		const now = new Date().toISOString();
		const expiresAt =
			settings.pendingTtlDays > 0
				? new Date(Date.now() + settings.pendingTtlDays * 86_400_000).toISOString()
				: null;

		const [created] = await db
			.insert(requests)
			.values({
				mediaType: 'music',
				tmdbId: null,
				mbid: releaseGroupMbid,
				deezerAlbumId,
				title: snapshot.title,
				artistName: snapshot.artistName,
				primaryType: snapshot.primaryType,
				coverUrl: snapshot.coverUrl,
				year: snapshot.year,
				status: 'pending',
				seasons: null,
				episodes: null,
				episodeCountSnapshot: null,
				requestedBy: requester.id,
				actingUserId: requester.actingUserId ?? null,
				expiresAt
			})
			.returning();

		requestStreamEvents.emitRefresh({
			requesterId: requester.id,
			requestId: created.id,
			timestamp: now
		});

		const autoApprove = await this.getEffectiveAutoApprove(requester.id, requester.role, 'music');

		if (autoApprove) {
			try {
				return await this.approveInternal(created.id, requester, true);
			} catch (error) {
				logger.warn(
					{ requestId: created.id, error: error instanceof Error ? error.message : String(error) },
					'[Requests] Auto-approval failed; request left failed'
				);
				return this.getRequest(created.id);
			}
		}

		await getRequestNotificationService().notifyAdmins(
			'request_pending',
			{
				title: snapshot.title,
				mediaType: 'music',
				mbid: releaseGroupMbid ?? undefined,
				coverUrl: snapshot.coverUrl
			},
			created.id
		);

		return this.getRequest(created.id);
	}

	private async fetchMusicSnapshot(releaseGroupMbid: string): Promise<MusicSnapshot> {
		const group = await musicBrainz.getReleaseGroup(releaseGroupMbid);
		const year =
			group.year ??
			(group.firstReleaseDate ? new Date(group.firstReleaseDate).getFullYear() : null);
		return {
			title: group.title,
			artistName: group.artist?.name || 'Unknown artist',
			year,
			primaryType: group.primaryType ?? null,
			coverUrl: releaseGroupCoverUrl(releaseGroupMbid, 500),
			barcode: null
		};
	}

	private async fetchCatalogSnapshot(deezerAlbumId: string): Promise<MusicSnapshot> {
		const { album, artist } = await catalogAlbum(deezerAlbumId);
		return {
			title: album.title,
			artistName: artist.name,
			year: album.year,
			primaryType: album.primaryType,
			coverUrl: `https://api.deezer.com/album/${encodeURIComponent(deezerAlbumId)}/image?size=big`,
			barcode: album.barcode
		};
	}

	/**
	 * Scope sanity against the TMDB snapshot: seasons must exist with at
	 * least one episode, episode numbers must fit inside their season's
	 * episode count. Phantom scopes would otherwise silently count zero
	 * toward quota and never be satisfiable.
	 */
	private validateScopeAgainstSnapshot(
		scope: { seasons: number[]; episodes: RequestEpisodeEntry[] },
		snapshot: TmdbSnapshot
	): void {
		for (const s of scope.seasons) {
			const count = snapshot.seasonEpisodeCounts.get(s);
			if (count === undefined || count <= 0) {
				throw new RequestError('invalid_scope', `Season ${s} does not exist for this series`, 400, {
					season: s
				});
			}
		}
		for (const ep of scope.episodes) {
			const count = snapshot.seasonEpisodeCounts.get(ep.seasonNumber);
			if (count === undefined || count < ep.episodeNumber) {
				throw new RequestError(
					'invalid_scope',
					`Episode ${ep.seasonNumber}x${ep.episodeNumber} does not exist for this series`,
					400,
					{ season: ep.seasonNumber, episode: ep.episodeNumber }
				);
			}
		}
	}

	private normalizeScope(input: {
		mediaType: 'movie' | 'series';
		seasons?: number[];
		episodes?: RequestEpisodeEntry[];
	}) {
		const seasons = [
			...new Set((input.seasons ?? []).filter((s) => Number.isInteger(s) && s > 0))
		].sort((a, b) => a - b);
		const seen = new Set<string>();
		const episodes: RequestEpisodeEntry[] = [];
		for (const ep of input.episodes ?? []) {
			if (!Number.isInteger(ep.seasonNumber) || ep.seasonNumber <= 0) continue;
			if (!Number.isInteger(ep.episodeNumber) || ep.episodeNumber < 1) continue;
			const key = `${ep.seasonNumber}x${ep.episodeNumber}`;
			if (seen.has(key)) continue;
			seen.add(key);
			episodes.push({ seasonNumber: ep.seasonNumber, episodeNumber: ep.episodeNumber });
		}
		if (input.mediaType === 'series' && seasons.length === 0 && episodes.length === 0) {
			throw new RequestError(
				'invalid_scope',
				'A series request needs at least one season or episode',
				400
			);
		}
		return { seasons, episodes };
	}

	private async fetchSnapshot(
		mediaType: 'movie' | 'series',
		tmdbId: number
	): Promise<TmdbSnapshot> {
		if (mediaType === 'movie') {
			const details = await fetchMovieDetails(tmdbId);
			return {
				title: details.title,
				posterPath: details.poster_path ?? null,
				year: details.release_date ? new Date(details.release_date).getFullYear() : null,
				seasonEpisodeCounts: new Map(),
				isAnime: isLikelyAnimeMedia({
					genres: details.genres,
					originalLanguage: details.original_language,
					originCountries: details.production_countries?.map((c) => c.iso_3166_1),
					productionCountries: details.production_countries,
					title: details.title,
					originalTitle: details.original_title
				})
			};
		}
		const details = await fetchSeriesDetails(tmdbId);
		const seasonEpisodeCounts = new Map<number, number>();
		for (const s of details.seasons ?? []) {
			seasonEpisodeCounts.set(s.season_number, s.episode_count ?? 0);
		}
		return {
			title: details.name,
			posterPath: details.poster_path ?? null,
			year: details.first_air_date ? new Date(details.first_air_date).getFullYear() : null,
			seasonEpisodeCounts,
			isAnime: isLikelyAnimeMedia({
				genres: details.genres,
				originalLanguage: details.original_language,
				originCountries: details.origin_country,
				productionCountries: details.production_countries,
				title: details.name,
				originalTitle: details.original_name
			})
		};
	}

	/**
	 * Applies the in-library rules (spec §11): movie available -> hard error;
	 * movie wanted-already -> hard error unless unmonitored; series scope is
	 * filtered down to what has no files yet and, for viewers, is not already
	 * monitored (see requestable.ts).
	 */
	private async computeEffectiveScope(
		role: RequesterContext['role'],
		mediaType: 'movie' | 'series',
		tmdbId: number,
		scope: { seasons: number[]; episodes: RequestEpisodeEntry[] }
	) {
		if (mediaType === 'movie') {
			const [movie] = await db
				.select({ id: movies.id, hasFile: movies.hasFile, monitored: movies.monitored })
				.from(movies)
				.where(eq(movies.tmdbId, tmdbId))
				.limit(1);
			if (movie) {
				if (movie.hasFile) {
					throw new RequestError('already_available', 'Movie is already in the library', 409);
				}
				if (movie.monitored) {
					throw new RequestError(
						'already_in_library',
						'Movie is already in the library and monitored',
						409
					);
				}
			}
			return scope;
		}

		const state = await getSeriesLibraryState(tmdbId, scopeSeasonNumbers(scope));
		if (!state.inLibrary) return scope;

		// Admins may re-request what monitoring already covers, to have it
		// searched again; the request action is not offered to them.
		const viewer = role !== 'admin';
		const seasonWanted = (s: number) => viewer && state.monitoredSeasons.has(s);
		const episodeWanted = (key: string) => viewer && state.monitoredEpisodes.has(key);
		const keyOf = (e: RequestEpisodeEntry) => `${e.seasonNumber}x${e.episodeNumber}`;

		const keptSeasons = scope.seasons.filter(
			(s) => !(viewer && state.completeSeasons.has(s)) && !seasonWanted(s)
		);
		const keptEpisodes = scope.episodes.filter(
			(e) => !state.availableEpisodes.has(keyOf(e)) && !episodeWanted(keyOf(e))
		);
		if (keptSeasons.length === 0 && keptEpisodes.length === 0) {
			if (scope.seasons.some(seasonWanted) || scope.episodes.some((e) => episodeWanted(keyOf(e)))) {
				throw new RequestError(
					'already_in_library',
					'The selection is already in the library and monitored',
					409
				);
			}
			throw new RequestError(
				'already_available',
				'All selected episodes are already in the library',
				409
			);
		}
		return { seasons: keptSeasons, episodes: keptEpisodes };
	}

	/**
	 * Overlap is containment-aware in both directions: a whole-season entry
	 * covers every episode of that season, so a new episode collides with an
	 * existing season request and vice versa.
	 */
	private findScopeOverlap(
		a: { seasons: number[]; episodes: RequestEpisodeEntry[] },
		others: { seasons: number[]; episodes: RequestEpisodeEntry[] }[]
	): Record<string, unknown> | null {
		const aSeasons = new Set(a.seasons);
		const aEpisodes = new Set(a.episodes.map((e) => `${e.seasonNumber}x${e.episodeNumber}`));
		const seasons = new Set<number>();
		const episodes = new Set<string>();
		for (const other of others) {
			for (const s of other.seasons) {
				if (aSeasons.has(s)) seasons.add(s);
				// Other's season covers the new request's episodes in it.
				for (const key of aEpisodes) {
					if (key.startsWith(`${s}x`)) episodes.add(key);
				}
			}
			for (const e of other.episodes) {
				const key = `${e.seasonNumber}x${e.episodeNumber}`;
				if (aEpisodes.has(key)) episodes.add(key);
				// Other's episode falls inside the new request's season.
				if (aSeasons.has(e.seasonNumber)) episodes.add(key);
			}
		}
		if (seasons.size === 0 && episodes.size === 0) return null;
		return { seasons: [...seasons], episodes: [...episodes] };
	}

	// ---------------------------------------------------------------------------
	// Decisions
	// ---------------------------------------------------------------------------

	async reviewApproval(requestId: string, admin: RequesterContext) {
		const request = await this.getRequest(requestId);
		const { existing, qualities, maxResolution, folders } = approvalContext(request);
		const rootFolderId = existing
			? existing.rootFolderId
			: await this.resolveTargetRootFolder(request.mediaType as RequestMediaType, request.tmdbId);
		const profiles = await this.getSelectableProfiles(await this.getQualityLimits(admin));
		const chosen = existing ? existing.scoringProfileId : request.scoringProfileId;
		const scoringProfileId = profiles.find((p) => p.id === chosen)?.id ?? null;
		const defaultProfileId = (await qualityFilter.getDefaultScoringProfile()).id;
		return {
			title: request.title,
			existingId: existing?.id ?? null,
			qualities,
			maxResolution,
			folders,
			rootFolderId,
			profiles,
			scoringProfileId,
			defaultProfileId
		};
	}

	async approve(requestId: string, admin: RequesterContext, settings?: ApprovalSettings) {
		return this.approveInternal(requestId, admin, false, settings);
	}

	/**
	 * @param actor null for system re-drives (awaiting-target sweep); such
	 * approvals record no decidedBy instead of faking a user FK.
	 */
	private async approveInternal(
		requestId: string,
		actor: RequesterContext | null,
		autoApproved: boolean,
		settings?: ApprovalSettings
	) {
		const request = await this.getRequest(requestId);
		if (settings) {
			const { existing, folders, qualities, maxResolution } = approvalContext(request);
			if (
				!actor ||
				actor.role !== 'admin' ||
				settings.existingId !== (existing?.id ?? null) ||
				!folders.some((f) => f.id === settings.rootFolderId)
			) {
				throw new RequestError('invalid_status', 'Review the title and root folder again', 409);
			}
			const limits = await this.getQualityLimits(actor);
			limits.maxResolution = maxResolution;
			limits.resolutions = limits.resolutions.filter((q) => !isAboveResolution(q, maxResolution));
			request.scoringProfileId = await this.validateRequestedProfile(
				actor,
				settings.scoringProfileId,
				limits
			);
			if (settings.desiredResolution === 'keep') {
				if (qualities.length < 2)
					throw new RequestError('invalid_resolution', 'No multiple resolutions to keep', 400);
				for (const quality of qualities)
					await this.validateRequestedResolution(quality, request.scoringProfileId, limits);
				request.desiredResolution = null;
			} else {
				request.desiredResolution = await this.validateRequestedResolution(
					settings.desiredResolution ?? undefined,
					request.scoringProfileId,
					limits
				);
			}
		}
		if (!['pending', 'awaiting_target', 'failed'].includes(request.status)) {
			throw new RequestError(
				'invalid_status',
				`Cannot approve a request in status ${request.status}`,
				409
			);
		}

		// Claim the transition atomically: a concurrent approve (an admin
		// racing the awaiting-target sweep) must neither duplicate the add
		// work nor overwrite the winner's outcome with a failure.
		const claimedAt = new Date().toISOString();
		const claimed = await db
			.update(requests)
			.set({
				status: 'approved',
				...(settings && {
					scoringProfileId: request.scoringProfileId,
					desiredResolution: request.desiredResolution
				}),
				decidedBy: actor?.id ?? null,
				autoApproved,
				decidedAt: claimedAt,
				expiresAt: null,
				failureReason: null,
				updatedAt: claimedAt
			})
			.where(
				and(
					eq(requests.id, requestId),
					settings
						? eq(requests.status, 'pending')
						: inArray(requests.status, ['pending', 'awaiting_target', 'failed'])
				)
			)
			.returning({ id: requests.id });
		if (claimed.length === 0) {
			const current = await this.getRequest(requestId);
			throw new RequestError(
				'invalid_status',
				`Cannot approve a request in status ${current.status}`,
				409
			);
		}

		try {
			const targetFolderId =
				settings?.rootFolderId ??
				(await this.resolveTargetRootFolder(request.mediaType as RequestMediaType, request.tmdbId));
			if (!targetFolderId) {
				await this.setStatus(request, 'awaiting_target', {
					failureReason: 'No writable root folder is configured for this media type'
				});
				return this.getRequest(requestId);
			}

			if (request.mediaType === 'music') {
				await this.approveMusic(request, targetFolderId);
			} else if (request.mediaType === 'movie') {
				await this.approveMovie(
					request as typeof request & { tmdbId: number },
					targetFolderId,
					settings
				);
			} else {
				await this.approveSeries(
					request as typeof request & { tmdbId: number },
					targetFolderId,
					settings
				);
			}
		} catch (error) {
			const message = error instanceof Error ? error.message : 'Approval failed';
			await this.setStatus(request, 'failed', { failureReason: message });
			await getRequestNotificationService().notifyAdmins(
				'request_failed',
				{ title: request.title, mediaType: request.mediaType, reason: message },
				request.id
			);
			requestStreamEvents.emitRefresh({
				requesterId: request.requestedBy,
				requestId: request.id,
				timestamp: new Date().toISOString()
			});
			return this.getRequest(requestId);
		}

		const updated = await this.getRequest(requestId);

		// The predicate may already be satisfied (e.g. media landed while the
		// request waited, or the add path found everything present).
		const fulfilled = await this.evaluatePredicate(updated);
		if (fulfilled) {
			await this.markFulfilled(updated, 'request_fulfilled');
		} else {
			await getRequestNotificationService().notifyUser(
				request.requestedBy,
				autoApproved ? 'request_approved_auto' : 'request_approved',
				{ title: request.title, mediaType: request.mediaType },
				request.id
			);
		}

		requestStreamEvents.emitRefresh({
			requesterId: request.requestedBy,
			requestId: request.id,
			timestamp: claimedAt
		});
		return this.getRequest(requestId);
	}

	private async approveMusic(
		request: {
			id: string;
			mbid: string | null;
			deezerAlbumId: string | null;
			title: string;
			artistName: string | null;
			primaryType: string | null;
		},
		targetFolderId: string
	) {
		if (!request.mbid && !request.deezerAlbumId) {
			throw new RequestError('add_failed', 'The request has no album id', 409);
		}
		const result = request.mbid
			? await addAlbumFromReleaseGroup({
					mbid: request.mbid,
					rootFolderId: targetFolderId,
					monitored: true,
					search: true,
					monitorExisting: true
				})
			: await addAlbumFromDeezer({
					deezerAlbumId: request.deezerAlbumId!,
					title: request.title,
					artistName: request.artistName ?? '',
					primaryType: request.primaryType,
					rootFolderId: targetFolderId
				});
		await db.update(requests).set({ albumId: result.albumId }).where(eq(requests.id, request.id));
	}

	private async approveMovie(
		request: {
			id: string;
			tmdbId: number;
			title: string;
			scoringProfileId: string | null;
			desiredResolution: DesiredQuality | null;
			maxResolution: DesiredQuality | null;
			streamNow: boolean;
		},
		targetFolderId: string,
		settings?: ApprovalSettings
	) {
		const [existing] = await db
			.select({
				id: movies.id,
				monitored: movies.monitored,
				tmdbId: movies.tmdbId,
				imdbId: movies.imdbId,
				title: movies.title,
				year: movies.year,
				scoringProfileId: movies.scoringProfileId
			})
			.from(movies)
			.where(eq(movies.tmdbId, request.tmdbId))
			.limit(1);

		if (settings && settings.existingId !== (existing?.id ?? null))
			throw new RequestError('invalid_status', 'Library title changed', 409);
		if (existing) {
			if (settings) {
				await db
					.update(movies)
					.set({
						monitored: true,
						scoringProfileId: settings.scoringProfileId,
						desiredQualities:
							settings.desiredResolution === 'keep'
								? undefined
								: request.desiredResolution
									? [request.desiredResolution]
									: null
					})
					.where(eq(movies.id, existing.id));
			} else if (!existing.monitored) {
				await db.update(movies).set({ monitored: true }).where(eq(movies.id, existing.id));
			}
			await db.update(requests).set({ movieId: existing.id }).where(eq(requests.id, request.id));
			if (request.streamNow) await this.writeMoviePlaceholderSafely(existing.id);
			await triggerMovieSearch({
				movieId: existing.id,
				tmdbId: existing.tmdbId,
				imdbId: existing.imdbId ?? null,
				title: existing.title,
				year: existing.year ?? undefined,
				scoringProfileId: settings?.scoringProfileId ?? existing.scoringProfileId ?? undefined
			});
			return;
		}

		const result = await addMovieToLibrary({
			tmdbId: request.tmdbId,
			rootFolderId: targetFolderId,
			scoringProfileId: await this.usableProfileId(request.scoringProfileId),
			desiredQualities: request.desiredResolution ? [request.desiredResolution] : null,
			maxResolution: request.maxResolution,
			monitored: true,
			minimumAvailability: 'released',
			availabilityDelay: 0,
			searchOnAdd: true,
			wantsSubtitles: true
		});
		await db.update(requests).set({ movieId: result.movieId }).where(eq(requests.id, request.id));
		if (request.streamNow) await this.writeMoviePlaceholderSafely(result.movieId);
	}

	private async approveSeries(
		request: {
			id: string;
			tmdbId: number;
			seasons: number[] | null;
			episodes: RequestEpisodeEntry[] | null;
			scoringProfileId: string | null;
			desiredResolution: DesiredQuality | null;
			maxResolution: DesiredQuality | null;
			streamNow: boolean;
		},
		targetFolderId: string,
		settings?: ApprovalSettings
	) {
		// TMDB may have changed since create: approval proceeds with the
		// intersection of the stored scope and what TMDB still reports, and
		// fails outright when that intersection empties (spec §11).
		const snapshot = await this.fetchSnapshot('series', request.tmdbId);
		const seasonsWithEpisodes = new Set(
			[...snapshot.seasonEpisodeCounts.entries()]
				.filter(([, count]) => count > 0)
				.map(([season]) => season)
		);
		const requestedSeasons = (request.seasons ?? []).filter((s) => seasonsWithEpisodes.has(s));
		const requestedEpisodes = (request.episodes ?? []).filter((e) => {
			const count = snapshot.seasonEpisodeCounts.get(e.seasonNumber);
			return count !== undefined && e.episodeNumber <= count;
		});
		const hadScope = (request.seasons?.length ?? 0) + (request.episodes?.length ?? 0) > 0;
		if (hadScope && requestedSeasons.length === 0 && requestedEpisodes.length === 0) {
			throw new RequestError('add_failed', 'The requested seasons no longer exist on TMDB', 409);
		}
		if (
			hadScope &&
			(requestedSeasons.length !== (request.seasons?.length ?? 0) ||
				requestedEpisodes.length !== (request.episodes?.length ?? 0))
		) {
			await db
				.update(requests)
				.set({ seasons: requestedSeasons, episodes: requestedEpisodes })
				.where(eq(requests.id, request.id));
		}

		const requested = { seasons: requestedSeasons, episodes: requestedEpisodes };
		let show = await findLibrarySeries({ tmdbId: request.tmdbId });
		if (settings && settings.existingId !== (show?.id ?? null))
			throw new RequestError('invalid_status', 'Library title changed', 409);
		let fresh = false;
		if (!show) {
			const result = await addSeriesToLibrary(
				{
					tmdbId: request.tmdbId,
					rootFolderId: targetFolderId,
					scoringProfileId: await this.usableProfileId(request.scoringProfileId),
					desiredResolution: request.desiredResolution,
					maxResolution: request.maxResolution,
					monitored: true,
					seasonFolder: true,
					seriesType: snapshot.isAnime ? 'anime' : 'standard',
					monitorType: 'none',
					monitorNewItems: 'none',
					monitorSpecials: false,
					monitoredSeasons: [
						...new Set([...requestedSeasons, ...requestedEpisodes.map((e) => e.seasonNumber)])
					],
					monitoredEpisodes: requestedEpisodes.length > 0 ? requestedEpisodes : undefined,
					// Searched below, once exactly the requested episodes are monitored.
					searchOnAdd: false,
					wantsSubtitles: true
				},
				// Requests name the seasons and episodes of TMDB.
				{ selectionNumbering: 'tmdb' }
			);
			fresh = result.outcome === 'added';
			show = await findLibrarySeries({ id: result.seriesId });
			if (!show) throw new RequestError('add_failed', 'The series could not be added', 409);
		}
		await db.update(requests).set({ seriesId: show.id }).where(eq(requests.id, request.id));

		// Also for a series just added: the fetch of a season can fail during the add.
		let rows: LibraryEpisode[];
		try {
			rows = await requireListedEpisodes(show, requested);
		} catch (error) {
			// The request fails, so nothing it added stays wanted.
			if (fresh) monitorExactly(show, new Set(), { fresh });
			throw error;
		}
		if (settings?.existingId) {
			await db
				.update(series)
				.set({
					scoringProfileId: settings.scoringProfileId,
					desiredResolution: request.desiredResolution
				})
				.where(eq(series.id, show.id));
		}
		const wanted = episodesInScope(rows, requested);
		const episodeIds = new Set(wanted.map((e) => e.id));
		monitorExactly(show, episodeIds, {
			fresh,
			seasonNumbers: usesDefaultOrdering(show) ? requestedSeasons : undefined
		});

		const placeholders = this.placeholderScope(show, requested, wanted);
		if (request.streamNow && placeholders) {
			await this.writeEpisodePlaceholdersSafely(
				show.id,
				placeholders.seasons,
				placeholders.episodes
			);
		}
		await triggerSeriesSearch({
			seriesId: show.id,
			tmdbId: show.tmdbId,
			title: show.title,
			episodeIds
		});
		await this.snapshotEpisodeCounts(request.id, wanted, requestedSeasons);
	}

	/**
	 * The scope in the numbering the library stores, for stream placeholders.
	 * Null when nothing matched: an empty scope would mean the whole series.
	 */
	private placeholderScope(
		show: LibrarySeries,
		requested: RequestScope,
		wanted: LibraryEpisode[]
	): RequestScope | null {
		if (usesDefaultOrdering(show)) return requested;
		if (wanted.length === 0) return null;
		return {
			seasons: [],
			episodes: wanted.map((e) => ({
				seasonNumber: e.storedSeason,
				episodeNumber: e.storedEpisode
			}))
		};
	}

	/** Best-effort placeholder writes: never fail the approval that triggered them. */
	private async writeMoviePlaceholderSafely(movieId: string): Promise<void> {
		try {
			const result = await createMoviePlaceholder(movieId);
			if (!result.written && result.reason) {
				logger.info(
					{ movieId, reason: result.reason },
					'[Requests] Stream placeholder not written'
				);
			}
		} catch (error) {
			logger.warn(
				{ movieId, error: error instanceof Error ? error.message : String(error) },
				'[Requests] Stream placeholder failed'
			);
		}
	}

	private async writeEpisodePlaceholdersSafely(
		seriesId: string,
		seasons: number[],
		episodes: RequestEpisodeEntry[]
	): Promise<void> {
		try {
			const result = await createEpisodePlaceholders(seriesId, { seasons, episodes });
			if (!result.written && result.reason) {
				logger.info(
					{ seriesId, reason: result.reason },
					'[Requests] Stream placeholders not written'
				);
			}
		} catch (error) {
			logger.warn(
				{ seriesId, error: error instanceof Error ? error.message : String(error) },
				'[Requests] Stream placeholders failed'
			);
		}
	}

	private async snapshotEpisodeCounts(
		requestId: string,
		wanted: LibraryEpisode[],
		requestedSeasons: number[]
	): Promise<void> {
		const snapshot = requestedSeasons
			.map((season) => ({ season, count: wanted.filter((e) => e.seasonNumber === season).length }))
			.filter((entry) => entry.count > 0);
		if (snapshot.length === 0) return;
		await db
			.update(requests)
			.set({ episodeCountSnapshot: snapshot })
			.where(eq(requests.id, requestId));
	}

	/**
	 * Target resolution: a writable root folder for the media type, preferring
	 * the anime/standard subtype match and then the isDefault flag. Returns
	 * null when no candidate exists (caller parks the request).
	 */
	private async resolveTargetRootFolder(
		mediaType: RequestMediaType,
		tmdbId: number | null
	): Promise<string | null> {
		return resolveDefaultRootFolderId(mediaType, tmdbId);
	}

	async decline(requestId: string, admin: RequesterContext, reason: string) {
		const request = await this.getRequest(requestId);
		if (!['pending', 'awaiting_target', 'approved', 'failed'].includes(request.status)) {
			throw new RequestError(
				'invalid_status',
				`Cannot decline a request in status ${request.status}`,
				409
			);
		}
		const now = new Date().toISOString();
		const claimed = await db
			.update(requests)
			.set({
				status: 'declined',
				declineReason: reason,
				failureReason: null,
				decidedAt: now,
				updatedAt: now
			})
			.where(
				and(
					eq(requests.id, requestId),
					inArray(requests.status, ['pending', 'awaiting_target', 'approved', 'failed'])
				)
			)
			.returning({ id: requests.id });
		if (claimed.length === 0) {
			const current = await this.getRequest(requestId);
			throw new RequestError(
				'invalid_status',
				`Cannot decline a request in status ${current.status}`,
				409
			);
		}
		// An approved request already wrote its stream placeholders; declining it
		// takes them back out so a denied title does not stay watchable.
		if (request.streamNow && (request.status === 'approved' || request.status === 'failed')) {
			try {
				if (request.mediaType === 'movie' && request.movieId) {
					await removeMoviePlaceholders(request.movieId);
				} else if (request.mediaType === 'series' && request.seriesId) {
					const show = await findLibrarySeries({ id: request.seriesId });
					const requested = {
						seasons: request.seasons ?? [],
						episodes: request.episodes ?? []
					};
					const scope =
						show &&
						this.placeholderScope(
							show,
							requested,
							episodesInScope(
								await loadLibraryEpisodes(show, scopeSeasonNumbers(requested)),
								requested
							)
						);
					if (scope) await removeEpisodePlaceholders(request.seriesId, scope);
				}
			} catch (error) {
				logger.warn(
					{
						requestId: request.id,
						error: error instanceof Error ? error.message : String(error)
					},
					'[Requests] Failed to remove stream placeholders on decline'
				);
			}
		}

		await getRequestNotificationService().notifyUser(
			request.requestedBy,
			'request_declined',
			{ title: request.title, mediaType: request.mediaType, reason },
			request.id
		);
		requestStreamEvents.emitRefresh({
			requesterId: request.requestedBy,
			requestId: request.id,
			timestamp: new Date().toISOString()
		});
		return this.getRequest(requestId);
	}

	async cancel(requestId: string, requester: RequesterContext) {
		const request = await this.getRequest(requestId);
		const isOwner = request.requestedBy === requester.id;
		const isAdmin = requester.role === 'admin';
		if (!isOwner && !isAdmin) {
			throw new RequestError('not_found', 'Request not found', 404);
		}
		if (request.status !== 'pending') {
			throw new RequestError('invalid_status', 'Only pending requests can be cancelled', 409);
		}
		const now = new Date().toISOString();
		const claimed = await db
			.update(requests)
			.set({ status: 'cancelled', decidedAt: now, updatedAt: now })
			.where(and(eq(requests.id, requestId), eq(requests.status, 'pending')))
			.returning({ id: requests.id });
		if (claimed.length === 0) {
			const current = await this.getRequest(requestId);
			throw new RequestError(
				'invalid_status',
				`Cannot cancel a request in status ${current.status}`,
				409
			);
		}
		requestStreamEvents.emitRefresh({
			requesterId: request.requestedBy,
			requestId: request.id,
			timestamp: new Date().toISOString()
		});
		return this.getRequest(requestId);
	}

	async retry(requestId: string, admin: RequesterContext) {
		const request = await this.getRequest(requestId);
		if (request.status !== 'failed') {
			throw new RequestError('invalid_status', 'Only failed requests can be retried', 409);
		}
		return this.approveInternal(requestId, admin, false);
	}

	/**
	 * DELETE verb: a pending request is cancelled (the row stays as the
	 * decision record); a decided one is removed outright. Active non-pending
	 * statuses fall into cancel's invalid_status 409 - approve/decline/retry
	 * are the verbs there.
	 */
	async cancelOrRemove(
		requestId: string,
		requester: RequesterContext
	): Promise<{ kind: 'cancelled'; request: typeof requests.$inferSelect } | { kind: 'removed' }> {
		const request = await this.getRequest(requestId);
		// `failed` stays an ACTIVE status (it blocks duplicates and carries the
		// Retry action), but unlike the other active statuses it is also
		// owner-removable - e.g. requests failed by media deletion, where the
		// requester prefers a fresh request over a retry.
		const cancellable =
			(ACTIVE_REQUEST_STATUSES as readonly string[]).includes(request.status) &&
			request.status !== 'failed';
		if (cancellable) {
			return { kind: 'cancelled', request: await this.cancel(requestId, requester) };
		}
		// Terminal: owner or admin may clear the row; the conditional delete
		// keeps a racing decline/expiry from being silently resurrected.
		const isOwner = request.requestedBy === requester.id;
		if (!isOwner && requester.role !== 'admin') {
			throw new RequestError('not_found', 'Request not found', 404);
		}
		const claimed = await db
			.delete(requests)
			.where(
				and(eq(requests.id, request.id), inArray(requests.status, [...TERMINAL_REQUEST_STATUSES]))
			)
			.returning({ id: requests.id });
		if (claimed.length === 0) {
			const current = await this.getRequest(requestId);
			throw new RequestError(
				'invalid_status',
				`Cannot remove a request in status ${current.status}`,
				409
			);
		}
		requestStreamEvents.emitRefresh({
			requesterId: request.requestedBy,
			requestId: request.id,
			timestamp: new Date().toISOString()
		});
		return { kind: 'removed' };
	}

	async markFulfilledAdmin(requestId: string) {
		const request = await this.getRequest(requestId);
		if (['declined', 'expired', 'cancelled', 'fulfilled'].includes(request.status)) {
			throw new RequestError(
				'invalid_status',
				`Cannot fulfill a request in status ${request.status}`,
				409
			);
		}
		const now = new Date().toISOString();
		const claimed = await db
			.update(requests)
			.set({ status: 'fulfilled', fulfilledAt: now, updatedAt: now })
			.where(
				and(
					eq(requests.id, requestId),
					inArray(requests.status, ['pending', 'approved', 'awaiting_target', 'failed'])
				)
			)
			.returning({ id: requests.id });
		if (claimed.length === 0) {
			const current = await this.getRequest(requestId);
			throw new RequestError(
				'invalid_status',
				`Cannot fulfill a request in status ${current.status}`,
				409
			);
		}
		await getRequestNotificationService().notifyUser(
			request.requestedBy,
			'request_fulfilled',
			{ title: request.title, mediaType: request.mediaType, status: 'fulfilled' },
			request.id
		);
		requestStreamEvents.emitRefresh({
			requesterId: request.requestedBy,
			requestId: request.id,
			timestamp: now
		});
		return this.getRequest(requestId);
	}

	// ---------------------------------------------------------------------------
	// Availability predicate (used by the projector and post-approval)
	// ---------------------------------------------------------------------------

	/**
	 * Movie: single-quality -> hasFile; multi-quality -> every effective
	 * desiredQualities bucket filled, except those above the request's ceiling,
	 * which nothing is downloaded for while it is open. Series: every scope episode has a file
	 * (unaired episodes keep the request open; monitoring acquires them).
	 */
	async evaluatePredicate(request: {
		id: string;
		mediaType: string;
		tmdbId: number | null;
		mbid?: string | null;
		albumId?: string | null;
		movieId: string | null;
		seriesId: string | null;
		seasons: number[] | null;
		episodes: RequestEpisodeEntry[] | null;
		maxResolution?: DesiredQuality | null;
	}): Promise<boolean> {
		if (request.mediaType === 'music') {
			const albumId =
				request.albumId ?? (request.mbid ? await this.findAlbumId(request.mbid) : null);
			if (!albumId) return false;
			const [album] = await db
				.select({ hasFile: albums.hasFile })
				.from(albums)
				.where(eq(albums.id, albumId))
				.limit(1);
			return album?.hasFile === true;
		}

		if (request.tmdbId === null) return false;

		if (request.mediaType === 'movie') {
			const movieId = request.movieId ?? (await this.findMovieId(request.tmdbId));
			if (!movieId) return false;
			const [movie] = await db
				.select({
					hasFile: movies.hasFile,
					desiredQualities: movies.desiredQualities,
					scoringProfileId: movies.scoringProfileId
				})
				.from(movies)
				.where(eq(movies.id, movieId))
				.limit(1);
			if (!movie) return false;
			if (!movie.hasFile) return false;

			const context = await resolveMovieMultiQuality(
				(movie.desiredQualities as never) ?? null,
				movie.scoringProfileId ?? null
			);
			if (!context.multiQuality) return true;

			const files = await db
				.select({ quality: movieFiles.quality })
				.from(movieFiles)
				.where(eq(movieFiles.movieId, movieId));
			const filled = new Set(
				files.map((f) => f.quality?.resolution).filter((r): r is string => typeof r === 'string')
			);
			return context.effective.every(
				(bucket) => filled.has(bucket) || isAboveResolution(bucket, request.maxResolution)
			);
		}

		const seriesId = request.seriesId ?? (await this.findSeriesId(request.tmdbId));
		if (!seriesId) return false;

		const show = await findLibrarySeries({ id: seriesId });
		if (!show) return false;
		const rows = await loadLibraryEpisodes(
			show,
			scopeSeasonNumbers({ seasons: request.seasons ?? [], episodes: request.episodes ?? [] })
		);

		const byKey = new Map(rows.map((r) => [`${r.seasonNumber}x${r.episodeNumber}`, r.hasFile]));

		for (const ep of request.episodes ?? []) {
			if (!byKey.get(`${ep.seasonNumber}x${ep.episodeNumber}`)) return false;
		}
		for (const season of request.seasons ?? []) {
			const seasonRows = rows.filter((r) => r.seasonNumber === season);
			if (seasonRows.length === 0) return false;
			if (!seasonRows.every((r) => r.hasFile)) return false;
		}
		return true;
	}

	private async findAlbumId(mbid: string): Promise<string | null> {
		const [row] = await db
			.select({ id: albums.id })
			.from(albums)
			.where(eq(albums.mbid, mbid))
			.limit(1);
		return row?.id ?? null;
	}

	private async findMovieId(tmdbId: number): Promise<string | null> {
		const [row] = await db
			.select({ id: movies.id })
			.from(movies)
			.where(eq(movies.tmdbId, tmdbId))
			.limit(1);
		return row?.id ?? null;
	}

	private async findSeriesId(tmdbId: number): Promise<string | null> {
		const [row] = await db
			.select({ id: series.id })
			.from(series)
			.where(eq(series.tmdbId, tmdbId))
			.limit(1);
		return row?.id ?? null;
	}

	/**
	 * Fulfillment is claimed conditionally on the row still being in an
	 * active state: a concurrent decline (or the TTL sweep) must win over a
	 * projector race, and vice versa. Notification fires only when this
	 * call performed the transition.
	 */
	private async markFulfilled(
		request: { id: string; requestedBy: string; title: string; mediaType: string },
		event: 'request_fulfilled'
	): Promise<void> {
		const now = new Date().toISOString();
		const claimed = await db
			.update(requests)
			.set({ status: 'fulfilled', fulfilledAt: now, updatedAt: now })
			.where(
				and(
					eq(requests.id, request.id),
					inArray(requests.status, ['pending', 'approved', 'awaiting_target'])
				)
			)
			.returning({ id: requests.id });
		if (claimed.length === 0) return;
		await getRequestNotificationService().notifyUser(
			request.requestedBy,
			event,
			{ title: request.title, mediaType: request.mediaType, status: 'fulfilled' },
			request.id
		);
	}

	/**
	 * Fulfill any pending/approved request whose media is now available.
	 * Called by the projector on library events and by the sweep. A pending
	 * request fulfilled this way skips approval entirely - the media exists.
	 */
	async advanceFulfilledByMedia(mediaType: 'movie' | 'series', tmdbId: number): Promise<number> {
		const active = await db
			.select()
			.from(requests)
			.where(
				and(
					eq(requests.mediaType, mediaType),
					eq(requests.tmdbId, tmdbId),
					inArray(requests.status, ['pending', 'approved', 'awaiting_target'])
				)
			);
		let count = 0;
		for (const request of active) {
			// Link ids opportunistically first so fulfilled rows carry them.
			if (!request.movieId && !request.seriesId) {
				const linkId =
					mediaType === 'movie' ? await this.findMovieId(tmdbId) : await this.findSeriesId(tmdbId);
				if (linkId) {
					await db
						.update(requests)
						.set(mediaType === 'movie' ? { movieId: linkId } : { seriesId: linkId })
						.where(eq(requests.id, request.id));
					if (mediaType === 'movie') {
						request.movieId = linkId;
					} else {
						request.seriesId = linkId;
					}
				}
			}
			if (await this.evaluatePredicate(request)) {
				await this.markFulfilled(request, 'request_fulfilled');
				requestStreamEvents.emitRefresh({
					requesterId: request.requestedBy,
					requestId: request.id,
					timestamp: new Date().toISOString()
				});
				count++;
			}
		}
		return count;
	}

	/** Distinct release groups of active music requests - the sweep's work list. */
	async listActiveMusicMbids(): Promise<string[]> {
		const rows = await db
			.selectDistinct({ mbid: requests.mbid })
			.from(requests)
			.where(
				and(
					eq(requests.mediaType, 'music'),
					isNotNull(requests.mbid),
					inArray(requests.status, [...ACTIVE_REQUEST_STATUSES])
				)
			);
		return rows.map((row) => row.mbid).filter((mbid): mbid is string => Boolean(mbid));
	}

	/** Fulfil active music requests whose album now exists with files. */
	async advanceFulfilledMusicByMbid(mbid: string): Promise<number> {
		const active = await db
			.select()
			.from(requests)
			.where(
				and(
					eq(requests.mediaType, 'music'),
					eq(requests.mbid, mbid),
					inArray(requests.status, ['pending', 'approved', 'awaiting_target'])
				)
			);
		let count = 0;
		for (const request of active) {
			if (!request.albumId) {
				const albumId = await this.findAlbumId(mbid);
				if (albumId) {
					await db.update(requests).set({ albumId }).where(eq(requests.id, request.id));
					request.albumId = albumId;
				}
			}
			if (await this.evaluatePredicate(request)) {
				await this.markFulfilled(request, 'request_fulfilled');
				requestStreamEvents.emitRefresh({
					requesterId: request.requestedBy,
					requestId: request.id,
					timestamp: new Date().toISOString()
				});
				count++;
			}
		}
		return count;
	}

	/** The same for requests with no MBID, found through their album row or name. */
	async advanceFulfilledCatalogMusic(): Promise<number> {
		const active = await db
			.select()
			.from(requests)
			.where(
				and(
					eq(requests.mediaType, 'music'),
					isNull(requests.mbid),
					inArray(requests.status, ['pending', 'approved', 'awaiting_target'])
				)
			);
		if (active.length === 0) return 0;
		const stored = storedAlbums();
		let count = 0;
		for (const request of active) {
			if (!request.albumId) {
				const match = matchStoredAlbum(stored, {
					deezerId: request.deezerAlbumId,
					title: request.title,
					artist: request.artistName,
					primaryType: request.primaryType
				});
				if (match) {
					await db.update(requests).set({ albumId: match.id }).where(eq(requests.id, request.id));
					request.albumId = match.id;
				}
			}
			if (await this.evaluatePredicate(request)) {
				await this.markFulfilled(request, 'request_fulfilled');
				requestStreamEvents.emitRefresh({
					requesterId: request.requestedBy,
					requestId: request.id,
					timestamp: new Date().toISOString()
				});
				count++;
			}
		}
		return count;
	}

	/** Re-drive awaiting_target requests (called when targets may exist). */
	async retryAwaitingTarget(): Promise<number> {
		const parked = await db
			.select({ id: requests.id, autoApproved: requests.autoApproved })
			.from(requests)
			.where(eq(requests.status, 'awaiting_target'));
		let advanced = 0;
		for (const row of parked) {
			// System re-drive: no actor, but the original auto-approve
			// provenance is preserved for the audit trail.
			const result = await this.approveInternal(row.id, null, row.autoApproved);
			if (result && result.status !== 'awaiting_target') advanced++;
		}
		return advanced;
	}

	/**
	 * Fail requests orphaned by media deletion. Approval always stamps the
	 * library id, and only the requests FK (ON DELETE SET NULL) clears it -
	 * so `approved` with both ids null is exactly the deleted-after-approval
	 * class, whether the delete came from the admin UI, bulk actions, or
	 * scan-driven removal. `failed` is not an active status, so re-requesting
	 * the title unlocks; nothing auto-retries a failed row. Called from the
	 * hourly sweep.
	 */
	async reconcileDeletedMedia(): Promise<number> {
		const orphaned = await db
			.select()
			.from(requests)
			.where(
				and(
					eq(requests.status, 'approved'),
					or(
						and(eq(requests.mediaType, 'music'), isNull(requests.albumId)),
						and(
							inArray(requests.mediaType, ['movie', 'series']),
							isNull(requests.movieId),
							isNull(requests.seriesId)
						)
					)
				)
			);
		let failed = 0;
		for (const request of orphaned) {
			const claimed = await db
				.update(requests)
				.set({
					status: 'failed',
					failureReason: 'Library item was deleted',
					updatedAt: new Date().toISOString()
				})
				.where(and(eq(requests.id, request.id), eq(requests.status, 'approved')))
				.returning({ id: requests.id });
			if (claimed.length === 0) continue;
			failed++;

			await getRequestNotificationService().notifyUser(
				request.requestedBy,
				'request_failed',
				{
					title: request.title,
					mediaType: request.mediaType,
					reason: 'Library item was deleted'
				},
				request.id
			);
			requestStreamEvents.emitRefresh({
				requesterId: request.requestedBy,
				requestId: request.id,
				timestamp: new Date().toISOString()
			});
		}
		return failed;
	}

	// ---------------------------------------------------------------------------
	// TTL sweep
	// ---------------------------------------------------------------------------

	async expireStalePending(): Promise<number> {
		const nowIso = new Date().toISOString();
		const stale = await db
			.select()
			.from(requests)
			.where(
				and(
					eq(requests.status, 'pending'),
					isNotNull(requests.expiresAt),
					sql`${requests.expiresAt} <= ${nowIso}`
				)
			);
		let expired = 0;
		for (const request of stale) {
			// Conditional update: a request approved between the select and
			// this write must not be expired underneath the approver.
			const claimed = await db
				.update(requests)
				.set({
					status: 'expired',
					declineReason: 'expired',
					decidedAt: nowIso,
					updatedAt: nowIso
				})
				.where(and(eq(requests.id, request.id), eq(requests.status, 'pending')))
				.returning({ id: requests.id });
			if (claimed.length === 0) continue;
			expired++;
			await getRequestNotificationService().notifyUser(
				request.requestedBy,
				'request_expired',
				{ title: request.title, mediaType: request.mediaType },
				request.id
			);
			requestStreamEvents.emitRefresh({
				requesterId: request.requestedBy,
				requestId: request.id,
				timestamp: nowIso
			});
		}
		return expired;
	}

	// ---------------------------------------------------------------------------
	// Quality profiles
	// ---------------------------------------------------------------------------

	/**
	 * What the requester may ask for: everything for an admin; for anyone else
	 * their own lists and ceiling, or the global ones where they have none.
	 */
	async getQualityLimits(
		requester: Pick<RequesterContext, 'id' | 'role'>,
		settings?: RequestSettings
	): Promise<RequestQualityLimits> {
		if (requester.role === 'admin') {
			return { profileIds: null, resolutions: [...DESIRED_QUALITIES], maxResolution: null };
		}
		const global = settings ?? (await getRequestSettingsService().getRequestSettings());
		const own = await getUserRequestSettingsService().getUserRequestSettings(requester.id);
		const ceiling = own.maxResolution ?? global.maxResolution;
		const maxResolution = ceiling === 'none' ? null : ceiling;
		const offered = own.selectableResolutions ?? global.selectableResolutions;
		return {
			profileIds: own.selectableScoringProfileIds ?? global.selectableScoringProfileIds,
			resolutions: DESIRED_QUALITIES.filter(
				(resolution) =>
					offered.includes(resolution) && !isAboveResolution(resolution, maxResolution)
			),
			maxResolution
		};
	}

	/**
	 * Video profiles the requester may pick (empty = no choice offered). One
	 * that only takes resolutions above the ceiling could never download.
	 */
	async getSelectableProfiles({
		profileIds: allowed,
		maxResolution
	}: RequestQualityLimits): Promise<SelectableScoringProfile[]> {
		if (allowed && allowed.length === 0) return [];

		const rows = await db
			.select({
				id: scoringProfiles.id,
				name: scoringProfiles.name,
				description: scoringProfiles.description,
				minResolution: scoringProfiles.minResolution,
				maxResolution: scoringProfiles.maxResolution,
				isDefault: scoringProfiles.isDefault
			})
			.from(scoringProfiles)
			.where(
				and(
					or(isNull(scoringProfiles.mediaKind), ne(scoringProfiles.mediaKind, 'music')),
					allowed ? inArray(scoringProfiles.id, allowed) : undefined
				)
			);

		// Admin-chosen order for the allowlist, name order otherwise.
		const order = new Map((allowed ?? []).map((id, index) => [id, index]));
		return rows
			.filter((row) => !isAboveResolution(row.minResolution, maxResolution))
			.map((row) => ({ ...row, isDefault: row.isDefault ?? false }))
			.sort((a, b) =>
				allowed ? (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0) : a.name.localeCompare(b.name)
			);
	}

	/**
	 * Create-time gate for a requested profile. Returns the id to store, or
	 * null for "no choice". Non-admins are held to the allowlist; anyone's
	 * pick must name an existing video profile.
	 */
	private async validateRequestedProfile(
		requester: RequesterContext,
		profileId: string | undefined,
		limits: RequestQualityLimits
	): Promise<string | null> {
		if (!profileId) return null;

		const selectable = await this.getSelectableProfiles(limits);
		if (selectable.some((p) => p.id === profileId)) return profileId;

		if (requester.role !== 'admin') {
			throw new RequestError(
				'profile_not_allowed',
				'This quality profile is not available for requests',
				403
			);
		}
		throw new RequestError('invalid_profile', 'Unknown quality profile', 400);
	}

	/**
	 * Create-time gate for a requested resolution. The picked profile must allow
	 * it: outside of its range, the limit would silently do nothing.
	 */
	private async validateRequestedResolution(
		resolution: DesiredQuality | undefined,
		profileId: string | null,
		limits: RequestQualityLimits
	): Promise<DesiredQuality | null> {
		if (!resolution) return null;
		if (!limits.resolutions.includes(resolution)) {
			throw new RequestError(
				'resolution_not_allowed',
				'This resolution is not available for requests',
				403
			);
		}
		if (profileId) {
			const [profile] = await db
				.select({ min: scoringProfiles.minResolution, max: scoringProfiles.maxResolution })
				.from(scoringProfiles)
				.where(eq(scoringProfiles.id, profileId))
				.limit(1);
			if (effectiveBuckets([resolution], profile?.min, profile?.max).length === 0) {
				throw new RequestError(
					'invalid_resolution',
					'The quality profile does not allow this resolution',
					400
				);
			}
		}
		return resolution;
	}

	/**
	 * Approval-time view of the stored pick: a profile deleted while the
	 * request waited falls back to the library/default profile instead of
	 * failing the add.
	 */
	private async usableProfileId(profileId: string | null): Promise<string | undefined> {
		if (!profileId) return undefined;
		const [row] = await db
			.select({ id: scoringProfiles.id })
			.from(scoringProfiles)
			.where(eq(scoringProfiles.id, profileId))
			.limit(1);
		if (!row) {
			logger.warn(
				{ scoringProfileId: profileId },
				'[Requests] Requested quality profile no longer exists; using the default'
			);
			return undefined;
		}
		return row.id;
	}

	// ---------------------------------------------------------------------------
	// Reads
	// ---------------------------------------------------------------------------

	async getRequest(requestId: string) {
		const [row] = await db.select().from(requests).where(eq(requests.id, requestId)).limit(1);
		if (!row) {
			throw new RequestError('not_found', 'Request not found', 404);
		}
		return row;
	}

	private listConditions(options: RequestListFilter) {
		const conditions = [];
		if (options.requesterId) {
			conditions.push(eq(requests.requestedBy, options.requesterId));
		}
		if (options.statuses && options.statuses.length > 0) {
			conditions.push(inArray(requests.status, options.statuses));
		}
		if (options.mediaType) {
			conditions.push(eq(requests.mediaType, options.mediaType));
		}
		if (options.viewer) conditions.push(visibleRequest(options.viewer));
		return conditions.length > 0 ? and(...conditions) : undefined;
	}

	/** How many rows `listRequests` would page through. */
	async countRequests(options: RequestListFilter): Promise<number> {
		const [row] = await db
			.select({ count: sql<number>`count(*)` })
			.from(requests)
			.where(this.listConditions(options));
		return row?.count ?? 0;
	}

	/** Everybody who has filed a request, for the admin's requester filter. */
	async listRequesters(): Promise<Array<{ id: string; name: string }>> {
		const rows = await db
			.selectDistinct({ id: user.id, displayUsername: user.displayUsername, name: user.name })
			.from(requests)
			.innerJoin(user, eq(requests.requestedBy, user.id));
		return rows
			.map((row) => ({ id: row.id, name: row.displayUsername || row.name || row.id }))
			.sort((a, b) => a.name.localeCompare(b.name));
	}

	async listRequests(
		options: RequestListFilter & {
			take?: number;
			skip?: number;
			sort?: 'added' | 'modified';
			/** Every matching row, for filters that can only run after the read. */
			unpaged?: boolean;
		}
	) {
		// Sanitized pagination: floor + clamp so negative or fractional
		// values can never become an unlimited/negative SQLite LIMIT-OFFSET.
		const take = Math.floor(Math.min(Math.max(options.take ?? 50, 1), 100));
		const skip = Math.floor(Math.max(options.skip ?? 0, 0));
		const query = db
			.select()
			.from(requests)
			.where(this.listConditions(options))
			// The id breaks ties, so that a row cannot show up on two pages.
			.orderBy(
				options.sort === 'modified' ? desc(requests.updatedAt) : desc(requests.createdAt),
				desc(requests.id)
			);
		return options.unpaged ? query : query.limit(take).offset(skip);
	}

	/**
	 * Distinct (mediaType, tmdbId) pairs of active requests - the sweep's
	 * work list. Keyed on identity rather than the 100 newest rows so an
	 * active request is never starved from fulfillment projection.
	 */
	async listActiveMediaKeys(): Promise<Array<{ mediaType: 'movie' | 'series'; tmdbId: number }>> {
		const rows = await db
			.selectDistinct({ mediaType: requests.mediaType, tmdbId: requests.tmdbId })
			.from(requests)
			.where(
				and(
					inArray(requests.mediaType, ['movie', 'series']),
					inArray(requests.status, [...ACTIVE_REQUEST_STATUSES])
				)
			);
		return rows.flatMap((r) =>
			r.tmdbId === null
				? []
				: [
						{
							mediaType: r.mediaType === 'movie' ? ('movie' as const) : ('series' as const),
							tmdbId: r.tmdbId
						}
					]
		);
	}

	async countByStatus(): Promise<Record<string, number>> {
		const rows = await db
			.select({ status: requests.status, count: sql<number>`count(*)` })
			.from(requests)
			.groupBy(requests.status);
		const result: Record<string, number> = {};
		for (const row of rows) {
			result[row.status] = row.count;
		}
		return result;
	}

	private async setStatus(
		request: { id: string },
		status: RequestStatus,
		extra: { declineReason?: string; failureReason?: string | null }
	) {
		const now = new Date().toISOString();
		await db
			.update(requests)
			.set({
				status,
				declineReason: extra.declineReason ?? null,
				failureReason: extra.failureReason ?? null,
				decidedAt: ['declined', 'expired', 'cancelled', 'approved', 'awaiting_target'].includes(
					status
				)
					? now
					: undefined,
				updatedAt: now
			})
			.where(eq(requests.id, request.id));
	}
}

let _instance: RequestService | null = null;

export function getRequestService(): RequestService {
	if (!_instance) {
		_instance = new RequestService();
	}
	return _instance;
}
