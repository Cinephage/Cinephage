/** The audio codecs Activity can be filtered by. */
export const AUDIO_CODEC_OPTIONS = [
	{ value: 'flac', label: 'FLAC' },
	{ value: 'alac', label: 'ALAC' },
	{ value: 'wav', label: 'WAV' },
	{ value: 'mp3', label: 'MP3' },
	{ value: 'aac', label: 'AAC' },
	{ value: 'ogg', label: 'OGG' },
	{ value: 'opus', label: 'Opus' },
	{ value: 'truehd', label: 'TrueHD' },
	{ value: 'dts-hd', label: 'DTS-HD' },
	{ value: 'dts', label: 'DTS' },
	{ value: 'eac3', label: 'DD+ (EAC3)' },
	{ value: 'ac3', label: 'DD (AC3)' }
];

// Ordered so the more specific name wins (DTS-HD before DTS, DD+ before DD)
const PATTERNS: Array<[string, RegExp]> = [
	['flac', /\bflac\b/i],
	['alac', /\balac\b/i],
	['wav', /\bwav\b/i],
	['mp3', /\bmp3\b/i],
	['truehd', /\btrue-?hd/i],
	['dts-hd', /\bdts[-. ]?(hd|x\b|ma\b)/i],
	['dts', /\bdts\b/i],
	['eac3', /\b(e-?ac-?3|ddp(?![a-z])|dd\+)/i],
	['ac3', /\b(ac-?3\b|dd(?=[. ]?[257]\.[01]))/i],
	['aac', /\baac(?![a-z])/i],
	['ogg', /\b(ogg|vorbis)\b/i],
	['opus', /\bopus\b/i]
];

/**
 * An album records its format in `quality.codec`. For video that field holds the
 * video codec, so the audio codec is read from the release name.
 */
export function getActivityAudioCodec(activity: {
	mediaType: string;
	releaseTitle: string | null;
	quality: { codec?: string } | null;
}): string | null {
	if (activity.mediaType === 'album' && activity.quality?.codec) {
		return activity.quality.codec.toLowerCase();
	}
	const title = activity.releaseTitle ?? '';
	return PATTERNS.find(([, pattern]) => pattern.test(title))?.[0] ?? null;
}
