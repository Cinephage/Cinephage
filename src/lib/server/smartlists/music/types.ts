import type { SmartListRecord } from '#lib/server/db/schema.js';

/**
 * Music smart-list vocabulary.
 *
 * A music list is still one row in `smart_lists`: the list-level controls
 * (profile, root folder, monitor, auto-add, exclusions, provenance) are the
 * same ones movie/TV lists use. What differs is the source - a playlist URL,
 * the new releases of the artists already monitored, or the owner's own
 * listening (`user-listening`) - and the item identity: a MusicBrainz
 * release group for an album, or a MusicBrainz recording for one wanted song.
 */

export type MusicListSource = 'playlist' | 'musicbrainz-new-releases' | 'user-listening';

export type MusicListItemKind = 'album' | 'song';

/** What adding a music pick covers: one wanted track, its release, or the artist's catalogue. */
export type MusicAddScope = 'track' | 'album' | 'artist';

/**
 * The list's own add scope. Anything unknown falls back to 'track', which for
 * song picks is one wanted track and for album picks means the album itself.
 */
export function musicAddScopeOf(list: SmartListRecord): MusicAddScope {
	return list.addScope === 'album' || list.addScope === 'artist' ? list.addScope : 'track';
}

export interface MusicListConfig {
	source: MusicListSource;
	url: string | null;
	/** Playlist tracks resolved per refresh. MusicBrainz allows ~1 request/s. */
	trackLimit: number;
	releaseTypes: string[];
	lookbackDays: number;
	artistLimit: number;
	/** Listening: how much recent plays count against all-time (0-100). */
	recentShare: number;
	/** Listening: max song candidates offered by a refresh (0 turns the lane off). */
	songLimit: number;
	/** Listening: max album candidates offered by a refresh (0 turns the lane off). */
	albumLimit: number;
}

export interface MusicListCandidate {
	/**
	 * MusicBrainz identity: the release-group id for an album, the recording id
	 * for a song. This is what makes the item unique inside the list.
	 */
	mbid: string;
	/** Album by default; a song is one wanted track inside a release group. */
	kind?: MusicListItemKind;
	/** Song only: the release group that holds the recording. */
	releaseGroupMbid?: string | null;
	title: string;
	artistName: string;
	artistMbid: string | null;
	year: number | null;
	primaryType: string | null;
	trackCount: number | null;
	coverUrl: string | null;
	/** Why this item is here, stored for the detail dialog. */
	reason?: string | null;
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
	const parsed = typeof value === 'number' ? value : Number(value);
	if (!Number.isFinite(parsed)) return fallback;
	return Math.min(Math.max(Math.round(parsed), min), max);
}

export function musicListConfig(list: SmartListRecord): MusicListConfig {
	const config = (list.externalSourceConfig ?? {}) as {
		url?: string;
		trackLimit?: number;
		releaseTypes?: string[];
		lookbackDays?: number;
		artistLimit?: number;
		recentShare?: number;
		songLimit?: number;
		albumLimit?: number;
	};

	const source: MusicListSource =
		list.listSourceType === 'musicbrainz-new-releases'
			? 'musicbrainz-new-releases'
			: list.listSourceType === 'user-listening'
				? 'user-listening'
				: 'playlist';

	return {
		source,
		url: config.url?.trim() || null,
		// 50 tracks is roughly one minute of gated MusicBrainz lookups on a cold
		// cache; the lookup cache makes later refreshes much cheaper.
		trackLimit: clampInt(config.trackLimit, 1, 200, 50),
		releaseTypes:
			Array.isArray(config.releaseTypes) && config.releaseTypes.length > 0
				? config.releaseTypes.filter((type): type is string => typeof type === 'string')
				: ['Album', 'EP'],
		lookbackDays: clampInt(config.lookbackDays, 1, 365, 30),
		artistLimit: clampInt(config.artistLimit, 1, 100, 30),
		recentShare: clampInt(config.recentShare, 0, 100, 50),
		songLimit: clampInt(config.songLimit, 0, 200, 12),
		albumLimit: clampInt(config.albumLimit, 0, 200, 8)
	};
}

/** Why a music list cannot refresh, or null when it is configured. */
export function musicListConfigError(list: SmartListRecord): string | null {
	return musicSourceConfigError({
		mediaType: list.mediaType,
		listSourceType: list.listSourceType,
		externalSourceConfig: list.externalSourceConfig
	});
}

/**
 * The same check for a create/update payload, before a row exists. A music list
 * must name a source; the playlist source must carry the URL that identifies it.
 */
export function musicSourceConfigError(input: {
	mediaType: string;
	listSourceType?: string | null;
	externalSourceConfig?: unknown;
}): string | null {
	if (input.mediaType !== 'music') return null;
	if (
		input.listSourceType !== 'playlist' &&
		input.listSourceType !== 'musicbrainz-new-releases' &&
		input.listSourceType !== 'user-listening'
	) {
		return 'A music list needs a playlist, new-releases or listening source';
	}
	if (input.listSourceType === 'playlist') {
		const config = (input.externalSourceConfig ?? {}) as { url?: string };
		if (!config.url?.trim()) return 'A playlist list needs a playlist URL';
	}
	return null;
}
