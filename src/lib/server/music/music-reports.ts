/**
 * What music writes to the diagnostic reports, matching what the movie and TV
 * pipelines record. Reporting never fails the operation it describes.
 */

import { randomUUID } from 'node:crypto';
import { and, eq, ne } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import {
	albums,
	artists,
	importFailures,
	rejectedReleases,
	renamingFailures
} from '#lib/server/db/schema.js';
import { createChildLogger } from '#lib/logging/index.js';
import { musicProfileService } from './MusicProfileService.js';
import type { MusicReleaseCandidate } from './MusicSearchService.js';

const logger = createChildLogger({ module: 'MusicReports', logDomain: 'system' });

/** Enough to explain an empty-handed search without flooding the report. */
const REJECTED_PER_SEARCH = 5;

function quietly(what: string, write: () => void): void {
	try {
		write();
	} catch (err) {
		logger.warn(
			{ err: err instanceof Error ? err.message : String(err) },
			`[MusicReports] could not record ${what}`
		);
	}
}

/**
 * Record the releases a search turned down when it found nothing to grab. A
 * release already listed for the album is not repeated: the scheduled search
 * sees the same results every run.
 */
export function recordRejectedMusicReleases(
	albumId: string,
	candidates: MusicReleaseCandidate[]
): void {
	if (candidates.length === 0) return;
	quietly('rejected releases', () => {
		const album = db
			.select({ title: albums.title, artistId: albums.artistId, artist: artists.name })
			.from(albums)
			.innerJoin(artists, eq(albums.artistId, artists.id))
			.where(eq(albums.id, albumId))
			.get();
		if (!album) return;

		const listed = new Set(
			db
				.select({ title: rejectedReleases.releaseTitle })
				.from(rejectedReleases)
				.where(and(eq(rejectedReleases.albumId, albumId), ne(rejectedReleases.status, 'resolved')))
				.all()
				.map((row) => row.title)
		);
		const profileName = musicProfileService.resolveForArtist(album.artistId).name;

		for (const candidate of candidates.slice(0, REJECTED_PER_SEARCH)) {
			if (listed.has(candidate.title)) continue;
			listed.add(candidate.title);
			const reasons = candidate.reasons?.length
				? candidate.reasons
				: ['Not in the quality profile'];
			db.insert(rejectedReleases)
				.values({
					id: randomUUID(),
					correlationId: randomUUID(),
					releaseTitle: candidate.title,
					indexerName: candidate.indexerName,
					indexerId: candidate.indexerId,
					indexerGuid: candidate.guid,
					protocol: candidate.protocol,
					albumId,
					mediaType: 'music',
					mediaTitle: `${album.artist} - ${album.title}`,
					rejectionReasons: reasons.map((reason) => ({
						type: 'quality',
						rule: reason,
						passed: false
					})),
					primaryReason: 'quality_profile_mismatch',
					ruleFired: reasons.join('; '),
					qualityProfileName: profileName,
					releaseSize: candidate.size,
					downloadUrl: candidate.downloadUrl,
					magnetUrl: candidate.magnetUrl,
					infoHash: candidate.infoHash
				})
				.run();
		}
	});
}

interface MusicImportSource {
	title: string;
	downloadClientId: string | null;
}

const unresolvedImport = (source: MusicImportSource) =>
	and(
		eq(importFailures.releaseTitle, source.title),
		source.downloadClientId
			? eq(importFailures.downloadClientId, source.downloadClientId)
			: undefined,
		ne(importFailures.status, 'resolved')
	);

function importStage(message: string) {
	if (/root folder/i.test(message)) return ['root_folder', 'root_folder_unavailable'] as const;
	if (/not a folder|no path/i.test(message))
		return ['path_resolution', 'path_unavailable'] as const;
	if (/ENOSPC|disk space/i.test(message)) return ['disk_space', 'insufficient_disk_space'] as const;
	return ['transfer', 'transfer_failed'] as const;
}

/** A download that could not be imported. A repeat attempt updates its record. */
export function recordMusicImportFailure(
	source: MusicImportSource,
	sourcePath: string | undefined,
	error: unknown
): void {
	quietly('an import failure', () => {
		const message = error instanceof Error ? error.message : String(error);
		const [failureStage, reason] = importStage(message);
		const values = {
			sourcePath: sourcePath ?? null,
			failureStage,
			reason,
			reasonDetail: message,
			failedAt: new Date().toISOString(),
			status: 'failed'
		};
		const existing = db.select().from(importFailures).where(unresolvedImport(source)).get();
		if (existing) {
			db.update(importFailures)
				.set({ ...values, attemptCount: existing.attemptCount + 1 })
				.where(eq(importFailures.id, existing.id))
				.run();
			return;
		}
		db.insert(importFailures)
			.values({
				...values,
				id: randomUUID(),
				correlationId: randomUUID(),
				releaseTitle: source.title,
				downloadClientId: source.downloadClientId
			})
			.run();
	});
}

export function resolveMusicImportFailures(source: MusicImportSource): void {
	quietly('a resolved import', () => {
		db.update(importFailures)
			.set({ status: 'resolved', resolvedAt: new Date().toISOString() })
			.where(unresolvedImport(source))
			.run();
	});
}

function renameReason(message: string): string {
	if (/source file is missing/i.test(message)) return 'source_not_found';
	if (/already exists|collision/i.test(message)) return 'collision';
	if (/EACCES|EPERM|permission/i.test(message)) return 'permission_denied';
	if (/ENOSPC|disk space/i.test(message)) return 'disk_full';
	if (/ENAMETOOLONG/i.test(message)) return 'path_too_long';
	return 'io_error';
}

export function recordMusicRenameFailure(failure: {
	fileId: string;
	sourcePath: string;
	intendedPath: string;
	error: string;
}): void {
	quietly('a renaming failure', () => {
		db.insert(renamingFailures)
			.values({
				id: randomUUID(),
				correlationId: randomUUID(),
				fileId: failure.fileId,
				fileType: 'track',
				sourcePath: failure.sourcePath,
				intendedPath: failure.intendedPath,
				reason: renameReason(failure.error),
				reasonDetail: failure.error
			})
			.run();
	});
}
