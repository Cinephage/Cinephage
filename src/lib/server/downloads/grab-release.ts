/**
 * One mapping from a scored release to the payload the grab service takes, for
 * every search: the request is the same for all of them, only the target
 * differs. A field left out here is a rule that silently does not apply: a
 * delay counted from the search instead of the publish date, a torrent removed
 * before the tracker's own seeding requirement.
 */

import type { EnhancedReleaseResult } from '#lib/server/indexers/types/index.js';
import type { ReleaseInfo } from '#lib/server/downloads/grab-types.js';

export function toGrabRelease(release: EnhancedReleaseResult): ReleaseInfo {
	return {
		title: release.title,
		infoHash: release.infoHash,
		magnetUrl: release.magnetUrl,
		downloadUrl: release.downloadUrl,
		indexerId: release.indexerId,
		indexerName: release.indexerName,
		size: release.size,
		protocol: release.protocol as 'torrent' | 'usenet' | 'streaming' | undefined,
		tmdbId: release.tmdbId,
		imdbId: release.imdbId,
		tvdbId: release.tvdbId,
		publishDate: release.publishDate,
		minimumRatio: release.torrent?.minimumRatio,
		minimumSeedTime: release.torrent?.minimumSeedTime
	};
}
