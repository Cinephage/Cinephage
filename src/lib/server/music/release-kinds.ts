import type { MusicReleaseGroup } from './types.js';

/** Secondary types that are not studio releases for this purpose. */
export const EXCLUDED_SECONDARY_TYPES = new Set([
	'Compilation',
	'Live',
	'Remix',
	'Demo',
	'Interview',
	'Soundtrack'
]);

/**
 * True for a studio album or EP: the primary type is Album (or a missing type,
 * which MusicBrainz leaves blank on some old release groups) or EP, and no
 * secondary type says live, compilation, remix, demo, interview or soundtrack.
 */
export function isStudioRelease(group: MusicReleaseGroup): boolean {
	const type = group.primaryType ?? 'Album';
	if (type !== 'Album' && type !== 'EP') return false;
	return !(group.secondaryTypes ?? []).some((entry) => EXCLUDED_SECONDARY_TYPES.has(entry));
}
