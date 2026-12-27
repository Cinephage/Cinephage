export interface EpisodeRange {
	start: number;
	/** Last episode of a multi-episode file; null for a single episode. */
	end: number | null;
}

/** Longest range accepted; a longer one is a typo. */
const MAX_EPISODES_PER_FILE = 50;

/** Read "3", "1-3" or "E01-E03". Null for anything else. */
export function parseEpisodeRange(input: string): EpisodeRange | null {
	const match = /^\s*e?(\d+)\s*(?:[-–]\s*e?(\d+)\s*)?$/i.exec(input);
	if (!match) return null;

	const start = Number(match[1]);
	const end = match[2] === undefined ? start : Number(match[2]);
	if (start < 1 || end < start || end - start >= MAX_EPISODES_PER_FILE) return null;

	return { start, end: end > start ? end : null };
}

export function formatEpisodeRange(start: number, end: number | null | undefined): string {
	if (start < 1) return '';
	return end && end > start ? `${start}-${end}` : String(start);
}

/** The end of a detected episode list, when it is an unbroken run. */
export function detectedEpisodeEnd(episodes: number[] | undefined): number | null {
	if (!episodes || episodes.length < 2) return null;
	const unbroken = episodes.every((episode, i) => episode === episodes[0] + i);
	return unbroken ? episodes[episodes.length - 1] : null;
}
