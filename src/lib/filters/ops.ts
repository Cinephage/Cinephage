/**
 * How a multi-value filter combines its ids.
 *
 * TMDB expresses this in the separator of the parameter itself: `with_genres=28,35`
 * requires BOTH genres, `with_genres=28|35` accepts EITHER. There is no syntax for
 * mixing the two, and a mixed value is not rejected - it silently returns a set
 * that matches neither reading, so this module is the only place allowed to
 * build or interpret one.
 *
 * Shared by the URL codecs (client and server) and by the TMDB query builder,
 * so the URL and the outgoing request cannot disagree.
 */
export type MatchOp = 'all' | 'any';

const SEPARATORS: Record<MatchOp, ',' | '|'> = { all: ',', any: '|' };

/** Both separators are accepted on read: every historical URL stays valid. */
const ANY_SEPARATOR = /[|,]/;

export function splitIdList(raw: string | null | undefined): string[] {
	return (raw ?? '')
		.split(ANY_SEPARATOR)
		.map((part) => part.trim())
		.filter(Boolean);
}

export function joinIdList(ids: readonly string[], op: MatchOp): string {
	return ids.join(SEPARATORS[op]);
}

/**
 * Read the operator out of a raw parameter. A `|` anywhere means an OR list -
 * including a legacy mixed value, which then normalises to a clean OR on the
 * next write instead of being reproduced.
 */
export function matchOpFromRaw(raw: string | null | undefined): MatchOp {
	return (raw ?? '').includes('|') ? 'any' : 'all';
}
