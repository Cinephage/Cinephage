/**
 * DelaySpecification
 *
 * Manages release delay logic similar to Radarr/Sonarr's delay profiles.
 * Allows waiting for better releases before automatically grabbing.
 *
 * Features:
 * - Protocol-based delays (torrent vs usenet)
 * - Quality-based delays (wait longer for lower qualities)
 * - Bypass conditions (immediate grab for high scores or best quality)
 * - Pending releases: they all wait, and the best one is taken once the first
 *   wait is over (see PendingReleaseTask)
 */

import type { GrabReason } from '#lib/types/grab-reason.js';
import { db } from '#lib/server/db/index.js';
import { delayProfiles, indexers, pendingReleases, movies, series } from '#lib/server/db/schema.js';
import { asc, eq, and, lte, desc, inArray, ne } from 'drizzle-orm';
import { createChildLogger } from '#lib/logging/index.js';
import type { HeldRelease } from '#lib/types/held-release.js';
import type { ReleaseCandidate } from './types.js';

const logger = createChildLogger({ module: 'DelaySpecification', logDomain: 'monitoring' });

/**
 * Result of delay calculation
 */
export interface DelayResult {
	shouldDelay: boolean;
	delayMinutes: number;
	processAt?: Date;
	reason?: string;
	bypassReason?: string;
}

export type PendingRelease = typeof pendingReleases.$inferSelect;

/** The movie, or the episodes of a series, that a release is for. */
export type PendingTarget = Pick<PendingRelease, 'movieId' | 'seriesId' | 'episodeIds'>;

/** Whether two releases are for the same movie, or share an episode. */
export function sharesTarget(a: PendingTarget, b: PendingTarget): boolean {
	if (a.movieId || b.movieId) return a.movieId === b.movieId;
	if (!a.seriesId || a.seriesId !== b.seriesId) return false;
	// No episodes recorded: the whole series.
	if (!a.episodeIds?.length || !b.episodeIds?.length) return true;
	return a.episodeIds.some((id) => b.episodeIds!.includes(id));
}

/** Whether a release for `outer` brings everything that one for `inner` would. */
export function coversTarget(outer: PendingTarget, inner: PendingTarget): boolean {
	if (!sharesTarget(outer, inner)) return false;
	if (outer.movieId || !outer.episodeIds?.length) return true;
	return (
		!!inner.episodeIds?.length && inner.episodeIds.every((id) => outer.episodeIds!.includes(id))
	);
}

/**
 * DelayProfileService
 *
 * Singleton service for managing delay profiles and pending releases
 */
class DelayProfileService {
	private static instance: DelayProfileService;

	static getInstance(): DelayProfileService {
		if (!DelayProfileService.instance) {
			DelayProfileService.instance = new DelayProfileService();
		}
		return DelayProfileService.instance;
	}

	/**
	 * Calculate delay for a release based on delay profiles.
	 * Uses publishDate to determine remaining delay (Sonarr-style: delay is from when
	 * the release was published, not from when we first saw it).
	 */
	async calculateDelay(
		release: ReleaseCandidate & { protocol: string; publishDate?: Date },
		options: {
			movieId?: string;
			seriesId?: string;
		}
	): Promise<DelayResult> {
		const profile = await this.getApplicableProfile(options);

		if (!profile || !profile.enabled) {
			return { shouldDelay: false, delayMinutes: 0, reason: 'No delay profile' };
		}

		// Bypass: preferred protocol grabs immediately
		if (profile.preferredProtocol && release.protocol === profile.preferredProtocol) {
			return {
				shouldDelay: false,
				delayMinutes: 0,
				bypassReason: `Preferred protocol: ${profile.preferredProtocol}`
			};
		}

		// Bypass: 4K grabs immediately if configured
		if (profile.bypassIfHighestQuality && release.quality?.resolution === '2160p') {
			return {
				shouldDelay: false,
				delayMinutes: 0,
				bypassReason: 'Highest quality (4K) - immediate grab'
			};
		}

		// Bypass: score above threshold grabs immediately
		if (profile.bypassIfAboveScore && release.score >= profile.bypassIfAboveScore) {
			return {
				shouldDelay: false,
				delayMinutes: 0,
				bypassReason: `Score ${release.score} >= bypass threshold ${profile.bypassIfAboveScore}`
			};
		}

		// Determine total delay from protocol and optional quality-specific override
		let delayMinutes = release.protocol === 'usenet' ? profile.usenetDelay : profile.torrentDelay;

		if (profile.qualityDelays && release.quality?.resolution) {
			const qualityDelay = profile.qualityDelays[release.quality.resolution];
			if (qualityDelay !== undefined) {
				delayMinutes = Math.max(delayMinutes, qualityDelay);
			}
		}

		if (delayMinutes <= 0) {
			return { shouldDelay: false, delayMinutes: 0, reason: 'Zero delay configured' };
		}

		// Calculate remaining delay from the release publish date (Sonarr-style).
		// If no publishDate is available, delay from now.
		const referenceTime = release.publishDate ?? new Date();
		const elapsedMs = Date.now() - referenceTime.getTime();
		const totalDelayMs = delayMinutes * 60 * 1000;
		const remainingMs = totalDelayMs - elapsedMs;

		if (remainingMs <= 0) {
			return {
				shouldDelay: false,
				delayMinutes: 0,
				reason: 'Delay already elapsed since publish date'
			};
		}

		const processAt = new Date(Date.now() + remainingMs);
		const remainingMinutes = Math.ceil(remainingMs / 60_000);
		return {
			shouldDelay: true,
			delayMinutes: remainingMinutes,
			processAt,
			reason: `Delay profile "${profile.name}": waiting ${remainingMinutes} more minutes`
		};
	}

	/**
	 * Get the applicable delay profile for content.
	 * Looks up the delay profile assigned directly to the movie or series,
	 * falling back to the first enabled profile if none is assigned.
	 */
	private async getApplicableProfile(options: {
		movieId?: string;
		seriesId?: string;
	}): Promise<typeof delayProfiles.$inferSelect | null> {
		// Try media-specific assignment first
		let delayProfileId: string | null | undefined;

		if (options.movieId) {
			const movie = await db.query.movies.findFirst({
				where: eq(movies.id, options.movieId),
				columns: { delayProfileId: true }
			});
			delayProfileId = movie?.delayProfileId;
		} else if (options.seriesId) {
			const show = await db.query.series.findFirst({
				where: eq(series.id, options.seriesId),
				columns: { delayProfileId: true }
			});
			delayProfileId = show?.delayProfileId;
		}

		if (delayProfileId) {
			const profile = await db.query.delayProfiles.findFirst({
				where: and(eq(delayProfiles.id, delayProfileId), eq(delayProfiles.enabled, true))
			});
			if (profile) return profile;
		}

		// No media-specific profile - use the first enabled profile (global default)
		const profiles = await db.query.delayProfiles.findMany({
			where: eq(delayProfiles.enabled, true),
			orderBy: [delayProfiles.sortOrder],
			limit: 1
		});
		return profiles[0] ?? null;
	}

	/**
	 * Add a release to pending (delay queue). A release that a later search finds
	 * again keeps the place it already has.
	 */
	async addToPending(
		release: ReleaseCandidate & {
			protocol: string;
			downloadUrl?: string;
			magnetUrl?: string;
			indexerId?: string;
			publishDate?: Date;
			minimumRatio?: number;
			minimumSeedTime?: number;
		},
		options: {
			movieId?: string;
			seriesId?: string;
			episodeIds?: string[];
			processAt: Date;
			delayProfileId?: string;
			grabReason?: GrabReason;
		}
	): Promise<string> {
		const target: PendingTarget = {
			movieId: options.movieId ?? null,
			seriesId: options.seriesId ?? null,
			episodeIds: options.episodeIds ?? null
		};
		const waiting = (await this.getPendingForTarget(target)).find(
			(pending) =>
				coversTarget(pending, target) &&
				coversTarget(target, pending) &&
				(pending.infoHash && release.infoHash
					? pending.infoHash.toLowerCase() === release.infoHash.toLowerCase()
					: pending.title === release.title && pending.indexerId === (release.indexerId ?? null))
		);
		if (waiting) {
			await db
				.update(pendingReleases)
				.set({
					score: release.score,
					// Download links may carry a token that runs out.
					downloadUrl: release.downloadUrl ?? waiting.downloadUrl,
					magnetUrl: release.magnetUrl ?? waiting.magnetUrl,
					minimumRatio: release.minimumRatio ?? waiting.minimumRatio,
					minimumSeedTime: release.minimumSeedTime ?? waiting.minimumSeedTime,
					grabReason: waiting.grabReason ?? options.grabReason ?? null
				})
				.where(eq(pendingReleases.id, waiting.id));
			return waiting.id;
		}

		const [entry] = await db
			.insert(pendingReleases)
			.values({
				title: release.title,
				infoHash: release.infoHash ?? null,
				indexerId: release.indexerId ?? null,
				downloadUrl: release.downloadUrl ?? null,
				magnetUrl: release.magnetUrl ?? null,
				movieId: options.movieId ?? null,
				seriesId: options.seriesId ?? null,
				episodeIds: options.episodeIds ?? null,
				score: release.score,
				size: release.size ?? null,
				protocol: release.protocol,
				quality: release.quality ?? null,
				delayProfileId: options.delayProfileId ?? null,
				publishDate: release.publishDate?.toISOString() ?? null,
				minimumRatio: release.minimumRatio ?? null,
				minimumSeedTime: release.minimumSeedTime ?? null,
				processAt: options.processAt.toISOString(),
				status: 'pending',
				grabReason: options.grabReason ?? null
			})
			.returning();

		logger.info(
			{
				id: entry.id,
				title: release.title,
				processAt: options.processAt.toISOString()
			},
			'[DelayService] Added release to pending queue'
		);

		return entry.id;
	}

	/**
	 * Releases that wait for the same movie or for some of the same episodes, best first.
	 */
	async getPendingForTarget(target: PendingTarget): Promise<PendingRelease[]> {
		const sameMedia = target.movieId
			? eq(pendingReleases.movieId, target.movieId)
			: target.seriesId
				? eq(pendingReleases.seriesId, target.seriesId)
				: undefined;
		if (!sameMedia) return [];

		const pending = await db.query.pendingReleases.findMany({
			where: and(sameMedia, eq(pendingReleases.status, 'pending')),
			orderBy: [desc(pendingReleases.score)]
		});
		return pending.filter((release) => sharesTarget(release, target));
	}

	/**
	 * Mark pending releases as superseded by the one that was grabbed
	 */
	async markAsSuperseded(ids: string[], supersededBy: string): Promise<void> {
		if (ids.length === 0) return;
		await db
			.update(pendingReleases)
			.set({ status: 'superseded', supersededBy })
			.where(inArray(pendingReleases.id, ids));
	}

	/**
	 * Get releases ready to be processed (delay expired)
	 */
	async getReadyReleases(): Promise<PendingRelease[]> {
		const now = new Date().toISOString();

		return db.query.pendingReleases.findMany({
			where: and(eq(pendingReleases.status, 'pending'), lte(pendingReleases.processAt, now)),
			orderBy: [desc(pendingReleases.score)]
		});
	}

	/**
	 * Mark a pending release as grabbed
	 */
	async markAsGrabbed(id: string): Promise<void> {
		await db.update(pendingReleases).set({ status: 'grabbed' }).where(eq(pendingReleases.id, id));
	}

	/**
	 * Mark a pending release as expired
	 */
	async markAsExpired(id: string): Promise<void> {
		await db.update(pendingReleases).set({ status: 'expired' }).where(eq(pendingReleases.id, id));
	}

	/**
	 * Clean up old pending releases. One that still waits is kept, however long
	 * its delay is: its age counts from the moment it was due.
	 */
	async cleanupOldReleases(maxAgeHours: number = 72): Promise<void> {
		const cutoff = new Date(Date.now() - maxAgeHours * 60 * 60 * 1000).toISOString();

		await db
			.update(pendingReleases)
			.set({ status: 'expired' })
			.where(and(eq(pendingReleases.status, 'pending'), lte(pendingReleases.processAt, cutoff)));

		await db
			.delete(pendingReleases)
			.where(and(ne(pendingReleases.status, 'pending'), lte(pendingReleases.addedAt, cutoff)));
	}

	/**
	 * Get all delay profiles
	 */
	async getProfiles(): Promise<(typeof delayProfiles.$inferSelect)[]> {
		return db.query.delayProfiles.findMany({
			orderBy: [delayProfiles.sortOrder]
		});
	}

	/**
	 * Create a delay profile
	 */
	async createProfile(profile: {
		name: string;
		usenetDelay?: number;
		torrentDelay?: number;
		qualityDelays?: Record<string, number>;
		preferredProtocol?: string;
		bypassIfHighestQuality?: boolean;
		bypassIfAboveScore?: number;
	}): Promise<string> {
		// Get max sort order
		const existing = await db.query.delayProfiles.findMany({
			orderBy: [desc(delayProfiles.sortOrder)],
			limit: 1
		});

		const sortOrder = (existing[0]?.sortOrder ?? 0) + 1;

		const [entry] = await db
			.insert(delayProfiles)
			.values({
				name: profile.name,
				sortOrder,
				usenetDelay: profile.usenetDelay ?? 0,
				torrentDelay: profile.torrentDelay ?? 0,
				qualityDelays: profile.qualityDelays ?? null,
				preferredProtocol: profile.preferredProtocol ?? null,
				bypassIfHighestQuality: profile.bypassIfHighestQuality ?? true,
				bypassIfAboveScore: profile.bypassIfAboveScore ?? null
			})
			.returning();

		return entry.id;
	}

	/**
	 * Update a delay profile
	 */
	async updateProfile(
		id: string,
		updates: Partial<{
			name: string;
			enabled: boolean;
			usenetDelay: number;
			torrentDelay: number;
			qualityDelays: Record<string, number>;
			preferredProtocol: string | null;
			bypassIfHighestQuality: boolean;
			bypassIfAboveScore: number | null;
		}>
	): Promise<void> {
		await db
			.update(delayProfiles)
			.set({
				...updates,
				updatedAt: new Date().toISOString()
			})
			.where(eq(delayProfiles.id, id));
	}

	/**
	 * Delete a delay profile
	 */
	async deleteProfile(id: string): Promise<void> {
		// Don't allow deleting the default profile
		if (id === 'default') {
			throw new Error('Cannot delete default delay profile');
		}

		await db.delete(delayProfiles).where(eq(delayProfiles.id, id));
	}

	/**
	 * A release that still waits, or undefined once it is settled.
	 */
	async getPendingRelease(id: string): Promise<PendingRelease | undefined> {
		return db.query.pendingReleases.findFirst({
			where: and(eq(pendingReleases.id, id), eq(pendingReleases.status, 'pending'))
		});
	}

	/**
	 * Releases that wait, the first one due first, with what they are for.
	 */
	async listPending(filter: { movieId?: string; seriesId?: string } = {}): Promise<HeldRelease[]> {
		const rows = await db
			.select({
				release: pendingReleases,
				movieTitle: movies.title,
				seriesTitle: series.title,
				indexerName: indexers.name
			})
			.from(pendingReleases)
			.leftJoin(movies, eq(pendingReleases.movieId, movies.id))
			.leftJoin(series, eq(pendingReleases.seriesId, series.id))
			.leftJoin(indexers, eq(pendingReleases.indexerId, indexers.id))
			.where(
				and(
					eq(pendingReleases.status, 'pending'),
					filter.movieId ? eq(pendingReleases.movieId, filter.movieId) : undefined,
					filter.seriesId ? eq(pendingReleases.seriesId, filter.seriesId) : undefined
				)
			)
			.orderBy(asc(pendingReleases.processAt), desc(pendingReleases.score));

		// Links are left out: they may carry a tracker's passkey.
		return rows.map(({ release, movieTitle, seriesTitle, indexerName }) => ({
			id: release.id,
			title: release.title,
			movieId: release.movieId,
			seriesId: release.seriesId,
			mediaTitle: movieTitle ?? seriesTitle,
			score: release.score,
			size: release.size,
			protocol: release.protocol,
			resolution: release.quality?.resolution ?? null,
			indexerName,
			processAt: release.processAt
		}));
	}
}

/**
 * Export singleton instance
 */
export const delayProfileService = DelayProfileService.getInstance();
