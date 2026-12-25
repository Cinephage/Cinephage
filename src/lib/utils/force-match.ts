/**
 * Which unmatched rows "Force match all" may act on. Shared by the button and
 * the endpoint, so it is never enabled for a row the server would skip.
 */

interface Candidate {
	confidence: number;
	tmdbId?: number;
	artistName?: string;
	musicId?: { kind: string };
}

export interface ForceMatchRow {
	mediaType: string;
	reason: string | null;
	parsedArtist: string | null;
	suggestedMatches: unknown;
}

const plain = (value: string) =>
	value
		.toLowerCase()
		.normalize('NFKD')
		.replace(/[\u0300-\u036f]/g, '')
		.replace(/[^a-z0-9]+/g, ' ')
		.trim();

export function isForceMatchEligible(row: ForceMatchRow, minScore: number): boolean {
	const [top, next] = (row.suggestedMatches as Candidate[] | null) ?? [];
	if (!top || top.confidence < minScore) return false;

	if (row.mediaType !== 'music') {
		return Boolean(top.tmdbId) && (row.reason === 'multiple_matches' || row.reason === 'released');
	}

	// A catalog score only compares titles, so the artist has to agree too, and
	// two equally good albums by that artist still need a person.
	if (top.musicId?.kind !== 'album' && top.musicId?.kind !== 'newAlbum') return false;
	if (row.reason === 'released') return true;
	const artist = plain(row.parsedArtist ?? '');
	if (!artist || plain(top.artistName ?? '') !== artist) return false;
	return !(next && next.confidence === top.confidence && plain(next.artistName ?? '') === artist);
}
