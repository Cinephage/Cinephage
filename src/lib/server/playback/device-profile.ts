/**
 * Device profile model.
 *
 * The client describes what it can play (a small Jellyfin-shaped profile:
 * comma lists for containers/codecs, per-codec video limits, subtitle
 * delivery methods, two bitrate ceilings) and the server decides. Built-in
 * profiles ship for the three target platforms so a client can start with a
 * measured/spec default and override it later.
 */

import { z } from 'zod';
import type { DeviceProfileInput, MediaContainer } from '#lib/types/playback.js';

const directPlayProfileSchema = z.object({
	type: z.enum(['video', 'audio']).default('video'),
	container: z.string().optional(),
	videoCodec: z.string().optional(),
	audioCodec: z.string().optional()
});

const transcodingProfileSchema = z.object({
	type: z.enum(['video', 'audio']).default('video'),
	protocol: z.enum(['hls', 'http']).optional(),
	container: z.string().optional(),
	videoCodec: z.string().optional(),
	audioCodec: z.string().optional(),
	segmentLength: z.number().positive().optional(),
	maxAudioChannels: z.number().int().positive().optional()
});

const videoCodecProfileSchema = z.object({
	codec: z.string().min(1),
	maxBitDepth: z.number().int().min(8).max(12).optional(),
	maxResolution: z
		.string()
		.regex(/^\d+x\d+$/, 'maxResolution must look like 1920x1080')
		.optional(),
	hdr: z.array(z.string()).optional(),
	maxFramerate: z.number().positive().optional()
});

const audioCodecProfileSchema = z.object({
	codec: z.string().min(1),
	maxChannels: z.number().int().positive().optional()
});

const subtitleProfileSchema = z.object({
	format: z.string().min(1),
	method: z.enum(['embed', 'external', 'burnIn'])
});

export const deviceProfileSchema = z.object({
	name: z.string().optional(),
	maxStreamingBitrate: z.number().int().positive().optional(),
	maxStaticBitrate: z.number().int().positive().optional(),
	directPlay: z.array(directPlayProfileSchema).default([]),
	transcode: z.array(transcodingProfileSchema).default([]),
	video: z.array(videoCodecProfileSchema).default([]),
	audio: z.array(audioCodecProfileSchema).default([]),
	subtitles: z.array(subtitleProfileSchema).default([])
});

export type DeviceProfile = z.infer<typeof deviceProfileSchema>;

/** Parsed/normalized profile the decision engine works on. */
export interface ResolvedProfile {
	name?: string;
	maxStaticBitrate?: number;
	maxStreamingBitrate?: number;
	directPlay: Array<{
		type: 'video' | 'audio';
		containers: MediaContainer[];
		videoCodecs: string[];
		audioCodecs: string[];
	}>;
	videoLimits: Record<string, VideoLimits>;
	/** Video codecs the device can decode at all (direct file or fMP4 remux). */
	decodeVideoCodecs: Set<string>;
	audioLimits: Record<string, { maxChannels?: number }>;
	/** Audio codecs the device can decode at all. */
	decodeAudioCodecs: Set<string>;
	subtitles: Array<{ format: string; method: 'embed' | 'external' | 'burnIn' }>;
	transcodeVideo?: {
		videoCodec: string;
		audioCodec: string;
		maxAudioChannels?: number;
		segmentLength?: number;
	};
}

export interface VideoLimits {
	maxBitDepth: number;
	hdr: string[];
	maxWidth?: number;
	maxHeight?: number;
	maxFramerate?: number;
}

const CONTAINER_TOKEN_MAP: Record<string, MediaContainer> = {
	mp4: 'mp4',
	m4v: 'mp4',
	mov: 'mp4',
	mkv: 'mkv',
	matroska: 'mkv',
	webm: 'webm',
	ts: 'ts',
	mpegts: 'ts',
	m2ts: 'ts',
	avi: 'avi',
	mpeg: 'mpeg',
	mpg: 'mpeg'
};

const CODEC_ALIASES: Record<string, string> = {
	avc: 'h264',
	h265: 'hevc',
	'x.264': 'h264',
	'x.265': 'hevc',
	'ac-3': 'ac3',
	dd: 'ac3',
	'e-ac-3': 'eac3',
	'e-ac3': 'eac3',
	'dd+': 'eac3'
};

const SUBTITLE_FORMAT_ALIASES: Record<string, string> = {
	vtt: 'webvtt',
	srt: 'subrip',
	pgs: 'hdmv_pgs_subtitle',
	dvdsub: 'dvd_subtitle',
	dvbsub: 'dvb_subtitle',
	dvb: 'dvb_subtitle'
};

const HDR_TOKEN_ALIASES: Record<string, string> = {
	hdr10: 'hdr10',
	hlg: 'hlg',
	hdr10plus: 'hdr10plus',
	'hdr10+': 'hdr10plus',
	dv: 'dv',
	dovi: 'dv',
	'dolby vision': 'dv'
};

function splitList(value?: string, canonicalize?: (token: string) => string | null): string[] {
	if (!value) return [];
	const out: string[] = [];
	for (const raw of value.split(',')) {
		const token = raw.trim().toLowerCase();
		if (!token) continue;
		const normalized = canonicalize ? canonicalize(token) : token;
		if (normalized && !out.includes(normalized)) out.push(normalized);
	}
	return out;
}

function canonicalContainerToken(token: string): string | null {
	return CONTAINER_TOKEN_MAP[token] ?? null;
}

function canonicalCodec(token: string): string {
	return CODEC_ALIASES[token] ?? token;
}

function canonicalSubtitleFormat(token: string): string {
	return SUBTITLE_FORMAT_ALIASES[token] ?? token;
}

export function canonicalHdrToken(token: string): string {
	const key = token.toLowerCase().trim();
	return HDR_TOKEN_ALIASES[key] ?? key;
}

export const DEFAULT_VIDEO_MAX_BIT_DEPTH = 8;

export function resolveProfile(profile: DeviceProfileInput): ResolvedProfile {
	const videoLimits: Record<string, VideoLimits> = {};
	const audioLimits: Record<string, { maxChannels?: number }> = {};

	for (const entry of profile.video ?? []) {
		const codec = canonicalCodec(entry.codec.toLowerCase().trim());
		const limits: VideoLimits = {
			maxBitDepth: entry.maxBitDepth ?? DEFAULT_VIDEO_MAX_BIT_DEPTH,
			hdr: (entry.hdr ?? []).map(canonicalHdrToken)
		};
		if (entry.maxResolution) {
			const [w, h] = entry.maxResolution.toLowerCase().split('x').map(Number);
			limits.maxWidth = w;
			limits.maxHeight = h;
		}
		if (entry.maxFramerate) limits.maxFramerate = entry.maxFramerate;
		videoLimits[codec] = limits;
	}

	for (const entry of profile.audio ?? []) {
		const codec = canonicalCodec(entry.codec.toLowerCase().trim());
		audioLimits[codec] = { maxChannels: entry.maxChannels };
	}

	const directPlay = (profile.directPlay ?? []).map((entry) => ({
		type: entry.type,
		containers: splitList(entry.container, canonicalContainerToken) as MediaContainer[],
		videoCodecs: splitList(entry.videoCodec, canonicalCodec),
		audioCodecs: splitList(entry.audioCodec, canonicalCodec)
	}));

	const decodeVideoCodecs = new Set<string>(Object.keys(videoLimits));
	const decodeAudioCodecs = new Set<string>(Object.keys(audioLimits));
	for (const entry of directPlay) {
		if (entry.type === 'video') {
			for (const codec of entry.videoCodecs) decodeVideoCodecs.add(codec);
			for (const codec of entry.audioCodecs) decodeAudioCodecs.add(codec);
		} else {
			for (const codec of entry.audioCodecs) decodeAudioCodecs.add(codec);
		}
	}

	const videoTranscode = (profile.transcode ?? []).find((entry) => entry.type === 'video');
	let transcodeVideo: ResolvedProfile['transcodeVideo'];
	if (videoTranscode) {
		const videoCodecs = splitList(videoTranscode.videoCodec, canonicalCodec);
		if (videoCodecs.length > 0) {
			transcodeVideo = {
				videoCodec: videoCodecs.includes('h264') ? 'h264' : videoCodecs[0],
				// The server only transcodes to AAC stereo; a client-supplied
				// codec string must never reach ffmpeg's `-c:a` argv.
				audioCodec: 'aac',
				maxAudioChannels: videoTranscode.maxAudioChannels,
				segmentLength: videoTranscode.segmentLength
			};
		}
	}

	return {
		name: profile.name,
		maxStaticBitrate: profile.maxStaticBitrate,
		maxStreamingBitrate: profile.maxStreamingBitrate,
		directPlay,
		videoLimits,
		decodeVideoCodecs,
		audioLimits,
		decodeAudioCodecs,
		subtitles: (profile.subtitles ?? []).map((entry) => ({
			format: canonicalSubtitleFormat(entry.format.toLowerCase().trim()),
			method: entry.method
		})),
		transcodeVideo
	};
}

/**
 * Built-in starting profiles. They model the decode capability of the target
 * platform class (not a measured device); a device probe or a client-built
 * profile overrides them per device.
 */
const builtInInputs = {
	web: {
		name: 'Web browser (Chrome)',
		maxStreamingBitrate: 120_000_000,
		maxStaticBitrate: 100_000_000,
		directPlay: [
			{
				type: 'video',
				container: 'mp4',
				videoCodec: 'h264,vp9,av1',
				audioCodec: 'aac,mp3,mp2,opus,flac,vorbis'
			},
			{
				type: 'video',
				container: 'webm',
				videoCodec: 'vp8,vp9,av1',
				audioCodec: 'vorbis,opus'
			}
		],
		transcode: [
			{
				type: 'video',
				protocol: 'hls',
				container: 'mp4',
				videoCodec: 'h264',
				audioCodec: 'aac',
				segmentLength: 3,
				maxAudioChannels: 2
			}
		],
		video: [
			{ codec: 'h264', maxBitDepth: 8, maxResolution: '3840x2160' },
			{ codec: 'vp9', maxBitDepth: 10, maxResolution: '3840x2160', hdr: ['hdr10', 'hlg'] },
			{ codec: 'av1', maxBitDepth: 10, maxResolution: '3840x2160', hdr: ['hdr10', 'hlg'] }
		],
		audio: [
			{ codec: 'aac', maxChannels: 8 },
			{ codec: 'opus', maxChannels: 8 },
			{ codec: 'flac', maxChannels: 8 },
			{ codec: 'mp3', maxChannels: 2 },
			{ codec: 'vorbis', maxChannels: 8 }
		],
		subtitles: [
			{ format: 'vtt', method: 'external' },
			{ format: 'ass', method: 'external' }
		]
	},
	webos: {
		name: 'LG webOS TV',
		maxStreamingBitrate: 120_000_000,
		maxStaticBitrate: 100_000_000,
		directPlay: [
			{
				type: 'video',
				container: 'mkv,mp4,ts',
				videoCodec: 'h264,hevc,av1,vp9',
				audioCodec: 'aac,ac3,eac3,opus,mp3,flac,vorbis,pcm_s16le,pcm_s24le'
			}
		],
		transcode: [
			{
				type: 'video',
				protocol: 'hls',
				container: 'mp4',
				videoCodec: 'h264',
				audioCodec: 'aac',
				segmentLength: 3,
				maxAudioChannels: 6
			}
		],
		video: [
			{ codec: 'h264', maxBitDepth: 8, maxResolution: '3840x2160' },
			{ codec: 'hevc', maxBitDepth: 10, maxResolution: '3840x2160', hdr: ['hdr10', 'hlg'] },
			{ codec: 'av1', maxBitDepth: 10, maxResolution: '3840x2160', hdr: ['hdr10', 'hlg'] },
			{ codec: 'vp9', maxBitDepth: 10, maxResolution: '3840x2160' }
		],
		// Jellyfin's webOS client caps only FLAC channels (2); the TV decodes the
		// rest itself, so no other channel ceilings are declared.
		audio: [{ codec: 'flac', maxChannels: 2 }],
		subtitles: [{ format: 'vtt', method: 'external' }]
	},
	android: {
		name: 'Android Media3 (phone / Google TV)',
		maxStreamingBitrate: 120_000_000,
		maxStaticBitrate: 100_000_000,
		directPlay: [
			{
				type: 'video',
				container: 'mkv,mp4,ts,webm',
				videoCodec: 'h264,hevc,av1,vp9,vp8',
				audioCodec: 'aac,ac3,eac3,opus,flac,mp3,vorbis'
			}
		],
		transcode: [
			{
				type: 'video',
				protocol: 'hls',
				container: 'mp4',
				videoCodec: 'h264',
				audioCodec: 'aac',
				segmentLength: 3,
				maxAudioChannels: 6
			}
		],
		video: [
			{ codec: 'h264', maxBitDepth: 8, maxResolution: '3840x2160' },
			{
				codec: 'hevc',
				maxBitDepth: 10,
				maxResolution: '3840x2160',
				hdr: ['hdr10', 'hlg', 'hdr10plus', 'dv']
			},
			{
				codec: 'av1',
				maxBitDepth: 10,
				maxResolution: '3840x2160',
				hdr: ['hdr10', 'hlg', 'hdr10plus', 'dv']
			},
			{ codec: 'vp9', maxBitDepth: 10, maxResolution: '3840x2160', hdr: ['hdr10', 'hlg'] },
			{ codec: 'vp8', maxBitDepth: 8, maxResolution: '3840x2160' }
		],
		audio: [],
		subtitles: [
			{ format: 'vtt', method: 'embed' },
			{ format: 'srt', method: 'embed' },
			{ format: 'ass', method: 'embed' },
			{ format: 'ssa', method: 'embed' },
			{ format: 'pgs', method: 'embed' }
		]
	}
} satisfies Record<string, DeviceProfileInput>;

export type BuiltInProfileId = keyof typeof builtInInputs;

const builtInProfiles = Object.fromEntries(
	Object.entries(builtInInputs).map(([id, input]) => [id, deviceProfileSchema.parse(input)])
) as Record<BuiltInProfileId, DeviceProfile>;

export const BUILT_IN_PROFILES: Readonly<Record<BuiltInProfileId, DeviceProfile>> = builtInProfiles;

export function getBuiltInProfile(id: string): DeviceProfile | undefined {
	return Object.hasOwn(builtInProfiles, id) ? builtInProfiles[id as BuiltInProfileId] : undefined;
}

export function listBuiltInProfiles(): Array<{ id: BuiltInProfileId; name: string }> {
	return (Object.keys(builtInProfiles) as BuiltInProfileId[]).map((id) => ({
		id,
		name: builtInProfiles[id].name ?? id
	}));
}
