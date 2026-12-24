/**
 * Content-identity guard (issue #598): decide whether a file about to be
 * imported is byte-identical to one the library already has, so the
 * transfer can be skipped instead of writing a duplicate.
 */

import type { movieFiles } from '#lib/server/db/schema.js';

type MediaInfo = NonNullable<typeof movieFiles.$inferSelect.mediaInfo>;

export interface ExistingFileIdentity {
	infoHash?: string | null;
	size?: number | null;
	mediaInfo?: MediaInfo | null;
}

/**
 * True when `candidate` is the same content as `existingFile`.
 *
 * `infoHash` match is authoritative (both sides are hashes of the same
 * torrent/nzb content) and decides it on its own. Otherwise falls back to
 * size plus full `mediaInfo` field equality, by value - good enough to tell
 * a genuine re-grab of the same release apart from a real upgrade, without
 * needing a file-content hash.
 *
 * The fallback is skipped entirely for `.strm` files. Mount-backed `.strm`
 * (e.g. NZBDav) can be genuinely probed and the result is meaningful, but
 * MediaInfoService.extractMediaInfo silently degrades to the exact same
 * hardcoded synthetic mediaInfo (getStrmMediaInfo) on *any* probe hiccup -
 * mount not ready yet, a timeout, an unreachable URL - which a size+
 * mediaInfo comparison can't tell apart from a real match. Writing a
 * `.strm` file is a few bytes, not a real transfer, so there's nothing to
 * save by risking a false positive here; only a real infoHash match
 * (genuinely the same grab) is trustworthy enough to skip it.
 */
export function contentAlreadyPresent(
	existingFile: ExistingFileIdentity,
	candidateInfoHash: string | null | undefined,
	candidateSize: number | null | undefined,
	candidateMediaInfo: MediaInfo | null | undefined,
	isStrm = false
): boolean {
	if (candidateInfoHash && existingFile.infoHash && candidateInfoHash === existingFile.infoHash) {
		return true;
	}

	if (isStrm) {
		return false;
	}

	if (
		candidateSize == null ||
		existingFile.size == null ||
		candidateSize !== existingFile.size ||
		!candidateMediaInfo ||
		!existingFile.mediaInfo
	) {
		return false;
	}

	return mediaInfoEqual(candidateMediaInfo, existingFile.mediaInfo);
}

function mediaInfoEqual(a: MediaInfo, b: MediaInfo): boolean {
	const keys = new Set<keyof MediaInfo>([
		...(Object.keys(a) as (keyof MediaInfo)[]),
		...(Object.keys(b) as (keyof MediaInfo)[])
	]);
	for (const key of keys) {
		if (!valuesEqual(a[key], b[key])) return false;
	}
	return true;
}

/**
 * Equality by value, the way media info is stored. One side is a fresh probe,
 * the other a row read back from the database, so the two never share an
 * object: nested values (the per-track inventory, chapters) have to be walked.
 * Object keys may come in any order and an `undefined` property counts as
 * absent, because JSON drops it on the way into the database. Arrays are
 * compared element by element, in order.
 */
function valuesEqual(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (Array.isArray(a) || Array.isArray(b)) {
		return (
			Array.isArray(a) &&
			Array.isArray(b) &&
			a.length === b.length &&
			a.every((value, index) => valuesEqual(value, b[index]))
		);
	}
	if (isRecord(a) && isRecord(b)) {
		for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
			if (!valuesEqual(a[key], b[key])) return false;
		}
		return true;
	}
	return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null;
}
