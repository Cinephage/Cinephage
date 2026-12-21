/**
 * What an embedded subtitle track is for, from its container flags and title.
 *
 * Many releases only name the track ("English SDH", "Polish Forced") and leave
 * the flags unset, so both are read. Shared by the code that reads tracks from
 * a fresh probe and the code that reads the inventory stored at scan time.
 */

export interface SubtitleTrackFlags {
	forced: boolean;
	hearingImpaired: boolean;
	commentary: boolean;
}

export function classifySubtitleTrack(track: {
	title?: string;
	forced?: boolean;
	hearingImpaired?: boolean;
	commentary?: boolean;
}): SubtitleTrackFlags {
	const title = track.title?.toLowerCase() ?? '';
	return {
		forced: track.forced === true || /forced|forcé/.test(title),
		hearingImpaired: track.hearingImpaired === true || /\b(sdh|cc|hi)\b/.test(title),
		commentary: track.commentary === true || /comment/.test(title)
	};
}
