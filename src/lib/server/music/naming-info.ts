/**
 * Database rows to naming facts, shared by the importer and the rename action.
 */

import type { MusicNamingInfo } from '#lib/server/library/naming/NamingService.js';
import type { albums, artists, tracks } from '#lib/server/db/schema.js';

export interface MusicFileQuality {
	format?: string | null;
	bitrateKbps?: number | null;
	bitDepth?: number | null;
	sampleRateHz?: number | null;
}

export function musicNamingInfo(
	album: typeof albums.$inferSelect,
	artist: typeof artists.$inferSelect | undefined,
	track?: typeof tracks.$inferSelect,
	options: { multiDisc?: boolean; file?: MusicFileQuality } = {}
): MusicNamingInfo {
	return {
		albumArtist: artist?.name,
		artist: track?.artistCredit,
		album: album.title,
		year: album.year,
		genre: album.genres?.[0] ?? artist?.genres?.[0],
		albumType: album.primaryType,
		label: album.labelName,
		trackNumber: track?.trackNumber,
		trackTitle: track?.title,
		discNumber: track?.discNumber,
		multiDisc: options.multiDisc,
		audioCodec: options.file?.format?.toUpperCase(),
		bitrateKbps: options.file?.bitrateKbps,
		bitDepth: options.file?.bitDepth,
		sampleRateHz: options.file?.sampleRateHz,
		artistMbId: artist?.mbid,
		albumMbId: album.mbid,
		trackMbId: track?.recordingMbid
	};
}
