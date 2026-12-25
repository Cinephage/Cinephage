import { randomUUID } from 'node:crypto';
import type { RequestHandler } from './$types.js';
import { db } from '#lib/server/db/index.js';
import { unmatchedFiles } from '#lib/server/db/schema.js';
import { and, eq, inArray } from 'drizzle-orm';
import { mediaMatcherService } from '#lib/server/library/media-matcher.js';
import { unmatchedFileService } from '#lib/server/library/unmatched-file-service.js';
import { isForceMatchEligible } from '#lib/utils/force-match.js';
import type { MusicMatchId } from '#lib/components/library/import/types.js';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { logger, createChildLogger } from '#lib/logging/index.js';

/**
 * POST /api/library/unmatched/force-match-all
 * Force-match all eligible unmatched files to their top candidate.
 * `isForceMatchEligible` decides which; near-ties are left for a person.
 *
 * Body: { minScore?: number (0-1, default 0.9), mediaType?: 'movie' | 'tv' | 'music' }
 * Without `mediaType`, every type is included.
 */
export const POST: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	try {
		const body = await event.request.json().catch(() => ({}));
		const minScore =
			typeof body.minScore === 'number' ? Math.max(0, Math.min(1, body.minScore)) : 0.9;

		// An unknown type must not fall through to matching everything.
		const { mediaType } = body;
		if (mediaType !== undefined && !['movie', 'tv', 'music'].includes(mediaType)) {
			return Response.json(
				{ success: false, error: 'Invalid mediaType', data: null },
				{ status: 400 }
			);
		}

		const candidates = await db
			.select({
				id: unmatchedFiles.id,
				mediaType: unmatchedFiles.mediaType,
				suggestedMatches: unmatchedFiles.suggestedMatches,
				parsedArtist: unmatchedFiles.parsedArtist,
				reason: unmatchedFiles.reason,
				correlationId: unmatchedFiles.correlationId
			})
			.from(unmatchedFiles)
			.where(
				and(
					inArray(unmatchedFiles.reason, ['multiple_matches', 'released', 'no_match']),
					mediaType ? eq(unmatchedFiles.mediaType, mediaType) : undefined
				)
			);

		const eligible = candidates.filter((f) => isForceMatchEligible(f, minScore));

		let matched = 0;
		let failed = 0;

		// Files bound for one album go together, so it is added only once.
		const albums = new Map<string, { musicId: MusicMatchId; fileIds: string[] }>();
		for (const file of eligible.filter((f) => f.mediaType === 'music')) {
			const [top] = file.suggestedMatches as unknown as Array<{ musicId: MusicMatchId }>;
			const key = JSON.stringify(top.musicId);
			const entry = albums.get(key) ?? { musicId: top.musicId, fileIds: [] };
			entry.fileIds.push(file.id);
			albums.set(key, entry);
		}
		for (const { musicId, fileIds } of albums.values()) {
			const result = await unmatchedFileService.matchFiles({
				fileIds,
				musicId,
				mediaType: 'music',
				allowMove: false
			});
			matched += result.matched;
			failed += result.failed;
		}

		for (const file of eligible.filter((f) => f.mediaType !== 'music')) {
			const top = (file.suggestedMatches as Array<{ tmdbId: number; confidence: number }>)[0];
			const correlationId = file.correlationId ?? randomUUID();
			const matchLogger = createChildLogger({ logDomain: 'scans' as const, correlationId });
			try {
				matchLogger.info(
					{ fileId: file.id, tmdbId: top.tmdbId, confidence: top.confidence },
					'[ForceMatchAll] Force-matching file to top candidate'
				);
				// Deliberate action: retire a displaced old file instead of
				// leaving a duplicate when the generated filename differs (#627).
				await mediaMatcherService.acceptMatch(
					file.id,
					top.tmdbId,
					file.mediaType as 'movie' | 'tv',
					{ allowReplace: true }
				);
				matched++;
				matchLogger.info(
					{ fileId: file.id, tmdbId: top.tmdbId },
					'[ForceMatchAll] Force-match successful'
				);
			} catch (err) {
				failed++;
				matchLogger.warn(
					{ fileId: file.id, tmdbId: top.tmdbId, err },
					'[ForceMatchAll] Failed to force-match file'
				);
			}
		}

		return Response.json({
			success: true,
			data: { matched, failed, eligible: eligible.length },
			meta: { timestamp: new Date().toISOString() }
		});
	} catch (error) {
		logger.error('[API] Error in force-match-all', error instanceof Error ? error : undefined);
		return Response.json(
			{
				success: false,
				error: error instanceof Error ? error.message : 'Force match all failed',
				data: null
			},
			{ status: 500 }
		);
	}
};
