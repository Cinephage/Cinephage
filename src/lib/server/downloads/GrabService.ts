import { originGrabReason, resolveGrabReason } from './grab-reason.js';
import { randomUUID } from 'node:crypto';
import { restoreReleaseLinks } from '#lib/server/indexers/restoreReleaseLinks.js';
import { grabDecisionPipeline } from '#lib/server/filters/GrabDecisionPipeline.js';
import { qualityFilter } from '#lib/server/quality/QualityFilter.js';
import { db } from '#lib/server/db/index.js';
import {
	movies,
	series,
	episodes,
	movieFiles,
	episodeFiles,
	rootFolders,
	alternateTitles,
	rejectedReleases,
	downloadHistory
} from '#lib/server/db/schema.js';
import { and, eq, inArray, ne } from 'drizzle-orm';
import type { GrabRequest, GrabResult, ResolvedContext, HandlerResult } from './grab-types.js';
import type { GrabDecisionContext, ExistingFile } from '#lib/server/filters/stages/grab/types.js';
import { mediaOccupancyService } from '#lib/server/acquisition/MediaOccupancyService.js';
import {
	episodeRequestCeiling,
	movieRequestCeiling
} from '#lib/server/requests/request-ceiling.js';
import { TorrentHandler } from './handlers/TorrentHandler.js';
import { UsenetHandler } from './handlers/UsenetHandler.js';
import { StreamingHandler } from './handlers/StreamingHandler.js';
import { NzbStreamingHandler } from './handlers/NzbStreamingHandler.js';
import { DebridHandler } from './handlers/DebridHandler.js';
import { getDefaultAcquisitionProtocol } from '#lib/server/settings/acquisition.js';
import { createChildLogger, getRequestId } from '#lib/logging/index.js';
import { grabRejectionLogLevel } from './grab-rejection-log-level.js';
import { resolveInfoHash } from '#lib/server/downloadClients/utils/hashUtils.js';
import {
	findUnmonitoredEpisodes,
	keepsUnmonitoredFiles
} from '#lib/server/downloadClients/import/unmonitored-episodes.js';
import { isStreamingPlaceholder } from '#lib/server/library/compare-library-file.js';
import { normalizeIdentityTitle } from '#lib/server/releases/release-identity.js';
import type { TargetIdentityInfo } from '#lib/server/filters/stages/grab/types.js';
import { acquisitionService } from '#lib/server/acquisition/AcquisitionService.js';
import type { CreateIntentResult } from '#lib/server/acquisition/AcquisitionService.js';
import { computeMovieQualitySlot } from '#lib/server/acquisition/slot-keys.js';
import { parseRelease } from '#lib/server/indexers/parser/index.js';
import { closesAudioGap, markMislabelledFiles } from '#lib/server/languages/language-shortfall.js';

const logger = createChildLogger({ module: 'GrabService', logDomain: 'downloads' });

const grabHashLocks = new Map<string, Promise<void>>();

async function withGrabHashLock<T>(
	infoHash: string | undefined,
	operation: () => Promise<T>
): Promise<T> {
	if (!infoHash) return operation();

	const previous = grabHashLocks.get(infoHash);
	let release!: () => void;
	const current = new Promise<void>((resolve) => {
		release = resolve;
	});
	grabHashLocks.set(infoHash, current);

	if (previous) await previous;
	try {
		return await operation();
	} finally {
		release();
		if (grabHashLocks.get(infoHash) === current) grabHashLocks.delete(infoHash);
	}
}

class GrabServiceImpl {
	private static instance: GrabServiceImpl;

	static getInstance(): GrabServiceImpl {
		if (!GrabServiceImpl.instance) {
			GrabServiceImpl.instance = new GrabServiceImpl();
		}
		return GrabServiceImpl.instance;
	}

	async grab(input: GrabRequest, opts?: { forceOverride?: boolean }): Promise<GrabResult> {
		const request = { ...input, release: await restoreReleaseLinks(input.release) };
		const infoHash = resolveInfoHash(
			request.release.infoHash,
			request.release.magnetUrl,
			request.release.downloadUrl
		);
		return withGrabHashLock(infoHash, () =>
			mediaOccupancyService.runExclusive(request.target, () =>
				this.grabUnlocked(request, opts?.forceOverride ?? false)
			)
		);
	}

	private async grabUnlocked(request: GrabRequest, forceOverride = false): Promise<GrabResult> {
		const { release, target, options } = request;
		// Known before the pipeline runs: the delay stage stores it with a held release
		options.grabReason = originGrabReason(options);

		// Forced grabs skip the stage that reads the ceiling of open requests.
		const resolved = await this.resolveTarget(request, !forceOverride && !options.force);

		if (options.requireMonitored && !forceOverride) {
			const reason = await this.whyNotMonitored(resolved);
			if (reason) {
				logger.info({ title: release.title, target, reason }, '[Grab] No longer monitored');
				return {
					success: false,
					decision: {
						accepted: false,
						reason,
						rejectionType: 'not_monitored',
						upgradeStatus: 'rejected',
						scores: { candidate: 0 },
						audit: { stages: [], finalResult: { accepted: false, reason }, totalDurationMs: 0 }
					}
				};
			}
		}

		// When force-overriding, skip policy scoring - but identity is never
		// skippable and the acquisition still reserves its slot.
		if (forceOverride) {
			// Explicit admin override: the hard stages are intentionally skipped
			// (documented override path), unlike plain manual `force` grabs.
			options.overrideHardStages = true;

			const overrideExistingFiles = await this.getExistingFiles(request);
			const identity = await grabDecisionPipeline.evaluateIdentity({
				release,
				target,
				existingFiles: overrideExistingFiles,
				profile: resolved.profile,
				options,
				desiredQualities: resolved.desiredQualities,
				maxResolution: resolved.maxResolution,
				requestMaxResolution: resolved.requestMaxResolution,
				targetInfo: resolved.targetInfo,
				computed: {}
			});
			if (!identity.accepted) {
				logger.warn(
					{ title: release.title, reason: identity.reason },
					'[Grab] Override rejected by identity stage'
				);
				return {
					success: false,
					decision: {
						accepted: false,
						reason: identity.reason ?? 'Release does not match the target media',
						rejectionType: 'identity_mismatch',
						upgradeStatus: 'rejected',
						scores: { candidate: 0 },
						audit: { stages: [], finalResult: { accepted: false }, totalDurationMs: 0 }
					},
					error: identity.reason ?? 'Release does not match the target media'
				};
			}

			const reservation = await this.reserveSlot(request, resolved, undefined, 'override');
			if (!reservation.ok) {
				return this.conflictResult(reservation);
			}
			const intentId = reservation.intentId;
			options.intentId = intentId;

			let handlerResult: HandlerResult;
			try {
				handlerResult = await this.routeByProtocol(request, resolved);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				acquisitionService.failIntent(intentId, message);
				logger.error({ title: release.title, error: message }, '[Grab] Override handler threw');
				return {
					success: false,
					decision: {
						accepted: false,
						reason: message,
						upgradeStatus: 'rejected',
						scores: { candidate: 0 },
						audit: { stages: [], finalResult: { accepted: false }, totalDurationMs: 0 }
					},
					error: message
				};
			}
			if (!handlerResult.success) {
				acquisitionService.failIntent(intentId, handlerResult.error ?? 'Handler failed');
				logger.error(
					{ title: release.title, error: handlerResult.error },
					'[Grab] Override handler failed'
				);
				return {
					success: false,
					decision: {
						accepted: false,
						reason: handlerResult.error ?? 'Handler failed',
						upgradeStatus: 'rejected',
						scores: { candidate: 0 },
						audit: { stages: [], finalResult: { accepted: false }, totalDurationMs: 0 }
					},
					error: handlerResult.error
				};
			}
			this.linkIntentToResult(request, intentId, handlerResult.queueId);
			return {
				success: true,
				decision: {
					accepted: true,
					reason: 'force_override',
					upgradeStatus: 'new',
					scores: { candidate: 0 },
					audit: { stages: [], finalResult: { accepted: true }, totalDurationMs: 0 }
				},
				download: {
					queueId: handlerResult.queueId!,
					hash: handlerResult.hash,
					clientId: handlerResult.clientId!,
					clientName: handlerResult.clientName!,
					category: handlerResult.category ?? (resolved.mediaType === 'movie' ? 'movies' : 'tv'),
					addedToQueue: handlerResult.wasDuplicate !== true,
					wasDuplicate: handlerResult.wasDuplicate ?? false,
					isUpgrade: false
				}
			};
		}

		const decision = await this.decide(request, resolved);

		if (!decision.accepted) {
			const rejectionCtx = {
				title: release.title,
				rejectionType: decision.rejectionType,
				reason: decision.reason,
				stage: decision.audit.stages.find((s) => !s.skipped && s.result && !s.result.accepted)
					?.name,
				indexerId: release.indexerId,
				indexerName: release.indexerName,
				protocol: release.protocol,
				mediaType: resolved.mediaType,
				candidateScore: decision.scores.candidate,
				existingScore: decision.scores.existing,
				isAutomatic: options.isAutomatic,
				target
			};
			const level = grabRejectionLogLevel(options.isAutomatic);
			if (level === 'warn') {
				logger.warn(rejectionCtx, '[Grab] Release rejected');
			} else {
				logger.debug(rejectionCtx, '[Grab] Release rejected (automated search)');
			}

			// Persist rejection for diagnostic reports (fire-and-forget)
			this.persistRejectedRelease(release, resolved, decision).catch((err) =>
				logger.warn({ err }, '[Grab] Failed to persist rejected release record')
			);

			return { success: false, decision };
		}

		// Reserve the target slot with the pipeline-COMPUTED decision. The
		// intent is the durable acquisition authority; queue rows become a
		// transport projection linked via queueId. Slot exclusivity is
		// DB-enforced and applies to manual grabs too.
		const source = options.source ?? (options.isAutomatic ? 'automatic' : 'manual');
		const reservation = await this.reserveSlot(request, resolved, decision, source);
		if (!reservation.ok) {
			this.persistRejectedRelease(
				release,
				resolved,
				this.conflictResult(reservation).decision
			).catch((err) => logger.warn({ err }, '[Grab] Failed to persist rejected release record'));
			return this.conflictResult(reservation);
		}
		const intentId = reservation.intentId;
		options.intentId = intentId;

		// Handlers persist what they are given - hand them the COMPUTED
		// upgrade decision, never the caller's possibly-missing flag.
		options.isUpgrade = decision.upgradeStatus === 'upgrade';
		options.grabReason = resolveGrabReason(options, options.isUpgrade);

		let handlerResult: HandlerResult;
		try {
			handlerResult = await this.routeByProtocol(request, resolved);
		} catch (error) {
			// A throwing handler must not leak the reservation/intent: fail it
			// before surfacing the error.
			const message = error instanceof Error ? error.message : String(error);
			acquisitionService.failIntent(intentId, message);
			logger.error(
				{
					title: release.title,
					error: message,
					protocol: release.protocol,
					indexerId: release.indexerId,
					isAutomatic: options.isAutomatic
				},
				'[Grab] Handler threw while adding release to download client'
			);
			this.persistFailedGrab(release, resolved, options, message).catch((err) =>
				logger.warn({ err }, '[Grab] Failed to persist failed grab history record')
			);

			return { success: false, decision, error: message };
		}

		if (!handlerResult.success) {
			acquisitionService.failIntent(intentId, handlerResult.error ?? 'Handler failed');
			logger.error(
				{
					title: release.title,
					error: handlerResult.error,
					protocol: release.protocol,
					indexerId: release.indexerId,
					isAutomatic: options.isAutomatic
				},
				'[Grab] Handler failed to add release to download client'
			);
			this.persistFailedGrab(release, resolved, options, handlerResult.error).catch((err) =>
				logger.warn({ err }, '[Grab] Failed to persist failed grab history record')
			);

			return { success: false, decision, error: handlerResult.error };
		}

		this.linkIntentToResult(request, intentId, handlerResult.queueId);

		return {
			success: true,
			decision,
			download: {
				queueId: handlerResult.queueId!,
				hash: handlerResult.hash,
				clientId: handlerResult.clientId!,
				clientName: handlerResult.clientName!,
				category: handlerResult.category ?? (resolved.mediaType === 'movie' ? 'movies' : 'tv'),
				addedToQueue: handlerResult.wasDuplicate !== true,
				wasDuplicate: handlerResult.wasDuplicate ?? false,
				isUpgrade: decision.upgradeStatus === 'upgrade'
			}
		};
	}

	/**
	 * Why nobody wants the target any more, or undefined when it is monitored. A
	 * pack is still wanted for the sake of one of its episodes.
	 *
	 * The season's own flag does not count: an episode can be switched on in a
	 * season that is off, and is searched for right then. Switching a season off
	 * switches its episodes off with it.
	 */
	private async whyNotMonitored(resolved: ResolvedContext): Promise<string | undefined> {
		if (resolved.movieId) {
			const movie = await db.query.movies.findFirst({
				where: eq(movies.id, resolved.movieId),
				columns: { monitored: true }
			});
			return movie?.monitored ? undefined : 'The movie is not monitored';
		}
		if (!resolved.seriesId) return undefined;
		const show = await db.query.series.findFirst({
			where: eq(series.id, resolved.seriesId),
			columns: { monitored: true }
		});
		if (!show?.monitored) return 'The series is not monitored';
		if (!resolved.episodeIds?.length) return undefined;
		const wanted = await db.query.episodes.findFirst({
			where: and(inArray(episodes.id, resolved.episodeIds), eq(episodes.monitored, true)),
			columns: { id: true }
		});
		return wanted ? undefined : 'The episodes are not monitored';
	}

	/**
	 * Reserve the acquisition's target slots. Movie slots are quality-bucket
	 * aware; TV scope uses the expanded episode list from resolveTarget.
	 */
	private async reserveSlot(
		request: GrabRequest,
		resolved: ResolvedContext,
		decision: GrabResult['decision'] | undefined,
		source: 'manual' | 'automatic' | 'arr_push' | 'override'
	): Promise<CreateIntentResult> {
		const { release } = request;

		let qualitySlot = 'episodes';
		if (resolved.mediaType === 'movie') {
			const parsed = parseRelease(release.title);
			qualitySlot = await computeMovieQualitySlot(
				resolved.desiredQualities,
				resolved.profile?.id,
				parsed.resolution === 'unknown' ? undefined : parsed.resolution
			);
		}

		const infoHash = resolveInfoHash(release.infoHash, release.magnetUrl, release.downloadUrl);
		const identity = infoHash
			? ({ kind: 'info_hash', value: infoHash } as const)
			: release.guid && release.indexerId
				? ({ kind: 'indexer_guid', value: `${release.indexerId}:${release.guid}` } as const)
				: undefined;

		return acquisitionService.createIntent({
			mediaType: resolved.mediaType,
			movieId: resolved.movieId,
			seriesId: resolved.seriesId,
			seasonNumber: resolved.seasonNumber,
			episodeIds: resolved.episodeIds,
			qualitySlot,
			protocol: release.protocol ?? 'torrent',
			identity,
			releaseTitle: release.title,
			indexerId: release.indexerId,
			indexerName: release.indexerName,
			upgradeStatus: decision?.upgradeStatus,
			decision: decision
				? {
						reason: decision.reason,
						scores: decision.scores,
						upgradeStatus: decision.upgradeStatus,
						takenForLanguages: decision.takenForLanguages,
						forced: request.options.force
					}
				: undefined,
			source
		});
	}

	/**
	 * Attach the transport queue row to the intent, or - for protocols that
	 * finalize synchronously inside the handler (streaming, NZB streaming,
	 * which never enter the download queue) - complete the intent now.
	 */
	private linkIntentToResult(
		request: GrabRequest,
		intentId: string,
		queueId: string | undefined
	): void {
		const finalizesSynchronously =
			request.release.protocol === 'streaming' ||
			(request.release.protocol === 'usenet' && request.options.streamUsenet);
		if (finalizesSynchronously) {
			acquisitionService.completeIntent(intentId);
			return;
		}
		if (queueId) {
			acquisitionService.attachQueueId(intentId, queueId);
		}
	}

	/** Translate a reservation conflict into a rejection-shaped GrabResult. */
	private conflictResult(reservation: Extract<CreateIntentResult, { ok: false }>): GrabResult {
		const { kind, conflict } = reservation;
		const inQueue = conflict.queueId ? ' (active in download queue)' : '';
		const reason =
			kind === 'identity_conflict'
				? `Duplicate release: "${conflict.releaseTitle}" is already being acquired${inQueue}`
				: `Already acquiring "${conflict.releaseTitle}" for this slot${inQueue} - remove it first or wait for it to finish`;
		const rejectionType = kind === 'identity_conflict' ? 'duplicate_hash' : 'media_occupied';
		return {
			success: false,
			decision: {
				accepted: false,
				reason,
				rejectionType,
				upgradeStatus: 'rejected',
				scores: { candidate: 0 },
				audit: { stages: [], finalResult: { accepted: false, reason }, totalDurationMs: 0 }
			}
		};
	}

	private async resolveTarget(
		request: GrabRequest,
		readsRequestCeiling = true
	): Promise<ResolvedContext> {
		const { target } = request;
		let profileId: string | null;
		let rootFolderId: string | null;
		let mediaPath: string | undefined;
		let movieId: string | undefined;
		let seriesId: string | undefined;
		let episodeIds: string[] | undefined;
		let seasonNumber: number | undefined;
		let mediaType: 'movie' | 'tv' = 'movie';
		let desiredQualities: ResolvedContext['desiredQualities'];
		let maxResolution: ResolvedContext['maxResolution'];
		let requestMaxResolution: ResolvedContext['requestMaxResolution'];
		let targetInfo: TargetIdentityInfo | undefined;

		if (target.type === 'movie') {
			const movie = await db.query.movies.findFirst({ where: eq(movies.id, target.movieId) });
			if (!movie) throw new Error(`Movie not found: ${target.movieId}`);
			profileId = movie.scoringProfileId;
			rootFolderId = movie.rootFolderId;
			mediaPath = movie.path ?? undefined;
			movieId = movie.id;
			desiredQualities = movie.desiredQualities ?? undefined;
			maxResolution = movie.maxResolution;
			if (readsRequestCeiling) requestMaxResolution = await movieRequestCeiling(movie);
			targetInfo = {
				mediaType: 'movie',
				titles: await this.resolveTargetTitles('movie', movie.id, movie.title, movie.originalTitle),
				year: movie.year ?? undefined,
				tmdbId: movie.tmdbId,
				imdbId: movie.imdbId ?? null
			};
		} else {
			seriesId = 'seriesId' in target ? target.seriesId : undefined;
			const show = seriesId
				? await db.query.series.findFirst({ where: eq(series.id, seriesId) })
				: null;
			if (!show && seriesId) throw new Error(`Series not found: ${seriesId}`);
			profileId = show?.scoringProfileId ?? null;
			rootFolderId = show?.rootFolderId ?? null;
			mediaPath = show?.path ?? undefined;
			mediaType = 'tv';
			desiredQualities = show?.desiredResolution ? [show.desiredResolution] : undefined;
			maxResolution = show?.maxResolution;

			if (target.type === 'episode') {
				episodeIds = [target.episodeId];
			} else if (target.type === 'season') {
				seasonNumber = target.seasonNumber;
				episodeIds = target.episodeIds;
				// Season packs must carry a concrete episode scope. An empty
				// episodeIds list bypassed occupancy entirely and left queue
				// rows invisible to per-episode blocking checks - expand to
				// every episode of the season (the pack delivers them all).
				if (episodeIds.length === 0) {
					const seasonEpisodes = await db.query.episodes.findMany({
						where: and(
							eq(episodes.seriesId, seriesId!),
							eq(episodes.seasonNumber, target.seasonNumber)
						)
					});
					episodeIds = seasonEpisodes.map((episode) => episode.id);
				}
			} else {
				episodeIds = target.episodeIds;
				if (episodeIds.length === 0 && seriesId) {
					const conditions = [
						eq(episodes.seriesId, seriesId),
						eq(episodes.hasFile, false),
						ne(episodes.seasonNumber, 0)
					];
					if (request.options.isAutomatic) conditions.push(eq(episodes.monitored, true));
					const missingEpisodes = await db.query.episodes.findMany({
						where: and(...conditions)
					});
					episodeIds = missingEpisodes.map((episode) => episode.id);
				}
			}

			let episodeScope: TargetIdentityInfo['episodeScope'];
			if (episodeIds && episodeIds.length > 0) {
				if (readsRequestCeiling) {
					requestMaxResolution = await episodeRequestCeiling(show!, episodeIds);
				}
				const scoped = await db.query.episodes.findMany({
					where: and(eq(episodes.seriesId, seriesId!), inArray(episodes.id, episodeIds))
				});
				episodeScope = scoped.map((episode) => ({
					seasonNumber: episode.seasonNumber,
					episodeNumber: episode.episodeNumber
				}));

				// Single-episode targets must carry their season: IdentityStage
				// skips the season check when targetInfo.seasonNumber is null, so
				// without this a release for the same episode number in another
				// season (Show.S02E05 for target S01E05) would pass identity.
				if (target.type === 'episode' && seasonNumber === undefined && scoped.length === 1) {
					seasonNumber = scoped[0].seasonNumber;
				}
			}

			targetInfo = {
				mediaType: 'tv',
				titles: await this.resolveTargetTitles(
					'series',
					seriesId!,
					show!.title,
					show!.originalTitle
				),
				year: show!.year ?? undefined,
				tmdbId: show!.tmdbId,
				tvdbId: show!.tvdbId ?? null,
				imdbId: show!.imdbId ?? null,
				seasonNumber,
				episodeScope
			};
		}

		let rootFolderPath: string | undefined;
		if (rootFolderId) {
			const folder = await db.query.rootFolders.findFirst({
				where: eq(rootFolders.id, rootFolderId)
			});
			rootFolderPath = folder?.path ?? undefined;
		}

		const profile = profileId
			? ((await qualityFilter.getProfile(profileId)) ??
				(await qualityFilter.getDefaultScoringProfile()))
			: await qualityFilter.getDefaultScoringProfile();

		return {
			movieId,
			seriesId,
			episodeIds,
			seasonNumber,
			mediaType,
			profile,
			rootFolderPath,
			mediaPath,
			seriesPath: mediaType === 'tv' ? mediaPath : undefined,
			desiredQualities,
			maxResolution,
			requestMaxResolution,
			targetInfo
		};
	}

	/** Canonical title + original title + curated alternates, deduplicated. */
	private async resolveTargetTitles(
		mediaType: 'movie' | 'series',
		mediaId: string,
		canonicalTitle: string,
		originalTitle?: string | null
	): Promise<string[]> {
		const titles = [canonicalTitle];
		const seen = new Set([normalizeIdentityTitle(canonicalTitle)]);

		const push = (title: string | null | undefined) => {
			if (!title) return;
			const normalized = normalizeIdentityTitle(title);
			if (normalized.length === 0 || seen.has(normalized)) return;
			seen.add(normalized);
			titles.push(title);
		};

		push(originalTitle);
		const alternates = await db.query.alternateTitles.findMany({
			where: and(eq(alternateTitles.mediaType, mediaType), eq(alternateTitles.mediaId, mediaId))
		});
		for (const alternate of alternates) push(alternate.title);

		return titles;
	}

	/**
	 * What `grab` would decide, for a dry run. A delay is left out: the stage for
	 * it would put the release on hold.
	 */
	async preview(request: GrabRequest): Promise<GrabResult> {
		const decision = await this.decide(
			{ ...request, options: { ...request.options, skipDelay: true } },
			await this.resolveTarget(request)
		);
		return { success: decision.accepted, decision };
	}

	private async decide(request: GrabRequest, resolved: ResolvedContext) {
		const existingFiles = await this.getExistingFiles(request);
		const ctx: GrabDecisionContext = {
			release: request.release,
			target: request.target,
			existingFiles,
			profile: resolved.profile,
			options: request.options,
			desiredQualities: resolved.desiredQualities,
			maxResolution: resolved.maxResolution,
			requestMaxResolution: resolved.requestMaxResolution,
			targetInfo: resolved.targetInfo,
			keptEpisodeIds: await this.getKeptEpisodeIds(request, existingFiles),
			filesOfOneRelease: await this.getFilesOfOneRelease(request),
			computed: {}
		};
		return grabDecisionPipeline.evaluate(ctx);
	}

	/**
	 * The import of an automatic pack leaves the files of unmonitored episodes
	 * alone, so they are no gain. Counted as one, they would have the same pack
	 * downloaded again and again: their files never get better. A streaming
	 * placeholder is replaced by any real file.
	 */
	private async getKeptEpisodeIds(
		{ target, options }: GrabRequest,
		existingFiles: ExistingFile[]
	): Promise<ReadonlySet<string> | undefined> {
		if (!('episodeIds' in target) || !keepsUnmonitoredFiles(options)) return undefined;
		const withFile = new Set(
			existingFiles
				.filter((file) => !isStreamingPlaceholder(file))
				.flatMap((file) => file.episodeIds ?? [])
		);
		return findUnmonitoredEpisodes(target.episodeIds.filter((id) => withFile.has(id)));
	}

	/**
	 * What the library has for the episodes of a release that is one file, such as
	 * "S01E01E02", a list for each. A longer range ("S01E01-E06") mostly comes as a
	 * file for each episode, and the import judges those one by one.
	 *
	 * Undefined when nothing speaks against the import: a person picked the release,
	 * it is a debrid download or a stream, whose files the import does not compare,
	 * or it brings a monitored episode that has no file.
	 */
	private async getFilesOfOneRelease(request: GrabRequest): Promise<ExistingFile[][] | undefined> {
		const { release, target, options } = request;
		if (target.type === 'movie' || !keepsUnmonitoredFiles(options)) return undefined;
		const isStream =
			release.protocol === 'streaming' || (release.protocol === 'usenet' && options.streamUsenet);
		if (isStream || this.isDebridGrab(request)) return undefined;
		const parsed = parseRelease(release.title).episode;
		const numbers = parsed?.episodes ?? [];
		if (parsed?.season === undefined) return undefined;
		if (numbers.length !== 2 && (numbers.length !== 3 || parsed.isSeasonPack)) return undefined;

		const named = await db.query.episodes.findMany({
			where: and(
				eq(episodes.seriesId, target.seriesId),
				eq(episodes.seasonNumber, parsed.season),
				inArray(episodes.episodeNumber, numbers)
			),
			columns: { id: true }
		});
		const episodeIds = named.map((episode) => episode.id);
		const files = await this.loadExistingFiles({
			...request,
			target: { type: 'series', seriesId: target.seriesId, episodeIds }
		});
		const byEpisode = episodeIds.map((id) => ({
			id,
			files: files.filter((file) => !isStreamingPlaceholder(file) && file.episodeIds?.includes(id))
		}));
		const missing = byEpisode.filter((episode) => episode.files.length === 0).map(({ id }) => id);
		if (missing.length > (await findUnmonitoredEpisodes(missing)).size) return undefined;
		return byEpisode.map((episode) => episode.files).filter((list) => list.length > 0);
	}

	private async getExistingFiles(request: GrabRequest): Promise<ExistingFile[]> {
		const files = await this.loadExistingFiles(request);
		if (!files.some((file) => file.audioGap)) return files;
		const audioGapIgnored = await this.whyNotForLanguage(request, files);
		if (!audioGapIgnored) return files;
		const { release, target } = request;
		const episodeCount = 'episodeIds' in target ? target.episodeIds.length : 1;
		return files.map(({ audioGap, ...file }) =>
			closesAudioGap(audioGap, release, episodeCount) ? { ...file, audioGapIgnored } : file
		);
	}

	/** Whether an automatic grab of the release goes to the debrid service. */
	private isDebridGrab({ release, options }: GrabRequest): boolean {
		if (release.protocol !== 'torrent') return false;
		const acquisition =
			!options.acquisitionProtocol || options.acquisitionProtocol === 'default'
				? getDefaultAcquisitionProtocol()
				: options.acquisitionProtocol;
		return acquisition === 'debrid';
	}

	/**
	 * Why a release may not replace files of equal quality for their missing audio
	 * language, undefined if it may. Only if its import checks the claim: that of
	 * a grab the user picked, a debrid download or a stream does not. And only if
	 * it replaces nothing but the files it is compared with.
	 */
	private async whyNotForLanguage(
		{ release, target, options }: GrabRequest,
		files: ExistingFile[]
	): Promise<string | undefined> {
		if (!options.isAutomatic) return 'only automatic grabs are';
		if (options.ignoreAudioGap) return options.ignoreAudioGap;
		if (release.protocol === 'streaming' || options.streamUsenet) {
			return 'the audio of a stream is not checked';
		}
		if (this.isDebridGrab({ release, target, options })) {
			return 'the audio of a debrid download is not checked';
		}
		if (target.type === 'movie') return undefined;

		const targeted = new Set(target.type === 'episode' ? [target.episodeId] : target.episodeIds);
		const otherEpisodes = 'it would replace files of other episodes';
		if (files.some((file) => file.episodeIds?.some((id) => !targeted.has(id)))) {
			return otherEpisodes;
		}

		const parsed = parseRelease(release.title).episode;
		if (!parsed) return 'its title names no episode';
		if (!parsed.isSeasonPack && !parsed.isCompleteSeries && (parsed.episodes?.length ?? 1) === 1) {
			return undefined;
		}
		const seasonNumbers = parsed.seasons ?? (parsed.season === undefined ? [] : [parsed.season]);
		const inLibrary = await db.query.episodes.findMany({
			where: and(eq(episodes.seriesId, target.seriesId), eq(episodes.hasFile, true)),
			columns: { id: true, seasonNumber: true, episodeNumber: true }
		});
		const isCompared = inLibrary
			.filter(
				(episode) =>
					parsed.isCompleteSeries ||
					seasonNumbers.length === 0 ||
					(seasonNumbers.includes(episode.seasonNumber) &&
						(parsed.isSeasonPack || parsed.episodes?.includes(episode.episodeNumber)))
			)
			.every((episode) => targeted.has(episode.id));
		return isCompared ? undefined : otherEpisodes;
	}

	private async loadExistingFiles(request: GrabRequest): Promise<ExistingFile[]> {
		const { target } = request;

		if (target.type === 'movie') {
			const files = await markMislabelledFiles(
				'movie',
				target.movieId,
				await db.query.movieFiles.findMany({
					where: eq(movieFiles.movieId, target.movieId)
				})
			);
			return files.map((f) => ({
				id: f.id,
				relativePath: f.relativePath,
				sceneName: f.sceneName,
				size: f.size,
				quality: f.quality as ExistingFile['quality'],
				releaseGroup: f.releaseGroup,
				probedAudioLanguages: f.probedAudioLanguages,
				mediaInfo: f.mediaInfo,
				isPlaceholder: f.isPlaceholder,
				audioGap: f.audioGap
			}));
		}

		const seriesId = 'seriesId' in target ? target.seriesId : undefined;
		if (!seriesId) return [];

		const files = await markMislabelledFiles(
			'series',
			seriesId,
			await db.query.episodeFiles.findMany({
				where: eq(episodeFiles.seriesId, seriesId)
			})
		);

		if (target.type === 'episode') {
			return files
				.filter((f) => f.episodeIds?.includes(target.episodeId))
				.map((f) => ({
					id: f.id,
					relativePath: f.relativePath,
					sceneName: f.sceneName,
					size: f.size,
					quality: f.quality as ExistingFile['quality'],
					releaseGroup: f.releaseGroup,
					episodeIds: f.episodeIds,
					probedAudioLanguages: f.probedAudioLanguages,
					mediaInfo: f.mediaInfo,
					isPlaceholder: f.isPlaceholder,
					audioGap: f.audioGap
				}));
		}

		if (target.type === 'season' || target.type === 'series') {
			const episodeIdSet = new Set(target.episodeIds);
			return files
				.filter((f) => f.episodeIds?.some((id) => episodeIdSet.has(id)))
				.map((f) => ({
					id: f.id,
					relativePath: f.relativePath,
					sceneName: f.sceneName,
					size: f.size,
					quality: f.quality as ExistingFile['quality'],
					releaseGroup: f.releaseGroup,
					episodeIds: f.episodeIds,
					probedAudioLanguages: f.probedAudioLanguages,
					mediaInfo: f.mediaInfo,
					isPlaceholder: f.isPlaceholder,
					audioGap: f.audioGap
				}));
		}

		return files.map((f) => ({
			id: f.id,
			relativePath: f.relativePath,
			sceneName: f.sceneName,
			size: f.size,
			quality: f.quality as ExistingFile['quality'],
			releaseGroup: f.releaseGroup,
			episodeIds: f.episodeIds,
			probedAudioLanguages: f.probedAudioLanguages,
			mediaInfo: f.mediaInfo,
			isPlaceholder: f.isPlaceholder,
			audioGap: f.audioGap
		}));
	}

	private async routeByProtocol(
		request: GrabRequest,
		resolved: ResolvedContext
	): Promise<HandlerResult> {
		const protocol = request.release.protocol;
		const requestedAcquisition = request.options.acquisitionProtocol;

		if (requestedAcquisition === 'debrid' && protocol !== 'torrent') {
			return {
				success: false,
				error: 'Debrid acquisition requires a torrent release'
			};
		}

		if (protocol === 'torrent') {
			const acquisitionProtocol =
				requestedAcquisition === 'default'
					? getDefaultAcquisitionProtocol()
					: (requestedAcquisition ??
						(request.options.isAutomatic ? getDefaultAcquisitionProtocol() : 'torrent'));

			if (acquisitionProtocol === 'debrid') {
				return new DebridHandler().handle(request, resolved);
			}
		}

		switch (protocol) {
			case 'torrent': {
				const handler = new TorrentHandler();
				return handler.handle(request, resolved);
			}
			case 'usenet': {
				if (request.options.streamUsenet) {
					const handler = new NzbStreamingHandler();
					return handler.handle(request, resolved);
				}
				const handler = new UsenetHandler();
				return handler.handle(request, resolved);
			}
			case 'streaming': {
				const handler = new StreamingHandler();
				return handler.handle(request, resolved);
			}
			default:
				logger.error(
					{ protocol, title: request.release.title },
					'Unknown or missing protocol in grab request'
				);
				return {
					success: false,
					error: `Unknown protocol: ${protocol ?? 'undefined'}`
				};
		}
	}

	private async persistRejectedRelease(
		release: GrabRequest['release'],
		resolved: ResolvedContext,
		decision: import('./grab-types.js').GrabResult['decision']
	): Promise<void> {
		// Resolve tmdbId from the linked movie or series
		let tmdbId: number | undefined;
		let mediaTitle: string | undefined;
		if (resolved.movieId) {
			const movie = await db.query.movies.findFirst({ where: eq(movies.id, resolved.movieId) });
			tmdbId = movie?.tmdbId ?? undefined;
			mediaTitle = movie?.title ?? undefined;
		} else if (resolved.seriesId) {
			const show = await db.query.series.findFirst({ where: eq(series.id, resolved.seriesId) });
			tmdbId = show?.tmdbId ?? undefined;
			mediaTitle = show?.title ?? undefined;
		}

		const rejectingStage = decision?.audit?.stages?.find(
			(s) => !s.skipped && s.result && !s.result.accepted
		);

		// Build structured rejection checks from all evaluated stages
		const rejectionReasons = decision?.audit?.stages
			?.filter((s) => !s.skipped && s.result != null)
			.map((s) => ({
				type: s.name,
				rule: s.result?.reason ?? s.name,
				passed: s.result?.accepted ?? true,
				detail: s.result?.details ? JSON.stringify(s.result.details) : undefined
			}));

		// Derive primary_reason category from the rejection type
		const primaryReason = (() => {
			switch (decision?.rejectionType) {
				case 'missing_required_format':
				case 'banned':
					return 'required_format_mismatch';
				case 'below_minimum':
				case 'desired_quality':
				case 'not_upgrade':
				case 'upgrades_disabled':
				case 'size_rejected':
					return 'quality_profile_mismatch';
				case 'pending_delay':
					return 'delay_profile_pending';
				default:
					return decision?.rejectionType ?? 'other';
			}
		})();

		await db.insert(rejectedReleases).values({
			id: randomUUID(),
			correlationId: getRequestId() ?? randomUUID(),
			releaseTitle: release.title,
			indexerName: release.indexerName ?? undefined,
			protocol: release.protocol ?? undefined,
			tmdbId: tmdbId ?? null,
			mediaType: resolved.mediaType,
			mediaTitle: mediaTitle ?? undefined,
			rejectionReasons:
				rejectionReasons && rejectionReasons.length > 0 ? rejectionReasons : undefined,
			primaryReason,
			ruleFired: rejectingStage?.result?.reason ?? decision?.reason ?? undefined,
			qualityProfileName: resolved.profile?.name ?? undefined,
			releaseSize: release.size ?? undefined,
			releaseGroup: release.releaseGroup ?? undefined,
			// Grab fields for future override
			downloadUrl: release.downloadUrl ?? undefined,
			magnetUrl: release.magnetUrl ?? undefined,
			infoHash: release.infoHash ?? undefined,
			indexerGuid: release.guid ?? undefined,
			indexerId: release.indexerId ?? undefined,
			rejectedAt: new Date().toISOString(),
			status: 'rejected'
		});
	}

	/**
	 * Records a grab attempt that reached routeByProtocol but failed there
	 * (e.g. "No enabled torrent download client configured") as a real
	 * download_history row.
	 */
	private async persistFailedGrab(
		release: GrabRequest['release'],
		resolved: ResolvedContext,
		options: GrabRequest['options'],
		errorMessage: string | undefined
	): Promise<void> {
		const now = new Date().toISOString();
		await db.insert(downloadHistory).values({
			// No real download ID exists - the attempt never reached a client,
			// so there's nothing to assign one from.
			downloadId: null,
			infoHash: release.infoHash,
			title: release.title,
			indexerId: release.indexerId,
			indexerName: release.indexerName,
			protocol: release.protocol,
			movieId: resolved.movieId,
			seriesId: resolved.seriesId,
			episodeIds: resolved.episodeIds,
			seasonNumber: resolved.seasonNumber,
			status: 'failed',
			statusReason: errorMessage ?? 'Grab failed',
			isUpgrade: options.isUpgrade ?? false,
			grabReason: options.grabReason,
			size: release.size,
			releaseGroup: release.releaseGroup,
			grabbedAt: now,
			completedAt: now
		});
	}
}

export const grabService = GrabServiceImpl.getInstance();
export { GrabServiceImpl as GrabService };
