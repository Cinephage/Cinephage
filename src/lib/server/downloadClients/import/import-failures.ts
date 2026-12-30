/**
 * The import failures shown in Monitoring > Reports.
 *
 * One row per problem of a release: the same failure on the next try counts up,
 * and an import that succeeds in the end closes what was recorded before it.
 */

import { and, eq, isNull, ne } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { importFailures } from '#lib/server/db/schema.js';
import { createChildLogger } from '#lib/logging/index.js';

const logger = createChildLogger({ module: 'ImportFailures', logDomain: 'imports' });

export type ImportFailureStage =
	| 'path_resolution'
	| 'dangerous_files'
	| 'disk_space'
	| 'root_folder'
	| 'library_entity'
	| 'transfer'
	| 'max_retries'
	// Unmatched tab's one-click Accept/Attach actions (DownloadMonitorService
	// enrollUnmatchedDownloads/trackUnmatchedDownloads) - distinct stages so
	// Reports can tell the two apart.
	| 'unmatched_accept'
	| 'unmatched_attach';

export type ImportFailureReason =
	| 'path_unavailable'
	| 'library_entity_missing'
	| 'root_folder_unavailable'
	| 'insufficient_disk_space'
	| 'dangerous_files_detected'
	| 'transfer_failed'
	| 'max_retries_exceeded'
	| 'archive_only'
	| 'audio_language_loss'
	| 'release_fault'
	| 'newer_library_file'
	| 'not_monitored'
	| 'not_upgrade'
	| 'no_linked_media'
	// Unmatched tab skip reasons - see DownloadMonitorService's
	// enrollUnmatchedDownloads/trackUnmatchedDownloads result.skipped reasons.
	| 'no_default_root_folder'
	| 'add_failed'
	| 'not_in_client'
	| 'client_unreachable'
	| 'foreign_category'
	| 'unsupported_filetype'
	| 'invalid_pair'
	| 'not_in_library'
	| 'no_library_file'
	| 'incomplete';

interface FailedRelease {
	releaseTitle: string;
	downloadClientId?: string | null;
}

/** What is still open for a release. */
function openFailuresOf({ releaseTitle, downloadClientId }: FailedRelease) {
	return and(
		eq(importFailures.releaseTitle, releaseTitle),
		downloadClientId
			? eq(importFailures.downloadClientId, downloadClientId)
			: isNull(importFailures.downloadClientId),
		ne(importFailures.status, 'resolved')
	);
}

export async function recordImportFailure(
	opts: FailedRelease & {
		sourcePath?: string;
		destinationPath?: string;
		failureStage: ImportFailureStage;
		reason: ImportFailureReason;
		reasonDetail?: string;
		dangerousFiles?: Array<{ path: string; extension: string }>;
		correlationId?: string;
	}
): Promise<void> {
	const latest = {
		failedAt: new Date().toISOString(),
		status: 'failed',
		reasonDetail: opts.reasonDetail ?? null,
		dangerousFiles: opts.dangerousFiles ?? null,
		...(opts.correlationId && { correlationId: opts.correlationId }),
		...(opts.sourcePath && { sourcePath: opts.sourcePath }),
		...(opts.destinationPath && { destinationPath: opts.destinationPath })
	};
	try {
		const [known] = await db
			.select({ id: importFailures.id, attemptCount: importFailures.attemptCount })
			.from(importFailures)
			.where(
				and(
					openFailuresOf(opts),
					eq(importFailures.failureStage, opts.failureStage),
					eq(importFailures.reason, opts.reason)
				)
			)
			.limit(1);
		if (known) {
			await db
				.update(importFailures)
				.set({ ...latest, attemptCount: known.attemptCount + 1 })
				.where(eq(importFailures.id, known.id));
			return;
		}
		await db.insert(importFailures).values({
			...latest,
			releaseTitle: opts.releaseTitle,
			downloadClientId: opts.downloadClientId ?? null,
			failureStage: opts.failureStage,
			reason: opts.reason
		});
	} catch (err) {
		logger.warn({ err }, '[ImportFailures] Failed to persist import failure record');
	}
}

/** Close the failures of a release that was imported after all. */
export async function resolveImportFailures(release: FailedRelease): Promise<void> {
	try {
		await db
			.update(importFailures)
			.set({ status: 'resolved', resolvedAt: new Date().toISOString() })
			.where(openFailuresOf(release));
	} catch (err) {
		logger.warn({ err }, '[ImportFailures] Failed to close import failure records');
	}
}
