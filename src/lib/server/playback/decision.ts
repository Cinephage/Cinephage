/**
 * Playback decision engine (pure).
 *
 * `decidePlayback` answers one question for a file's stream inventory and a
 * device profile: direct play, remux (copy video into fMP4 HLS while fixing
 * container/audio/subtitles), or transcode (re-encode video). No I/O, no
 * ffmpeg - the ffmpeg argv builder consumes the returned plan in T1/T2.
 *
 * Order is always direct -> remux -> transcode; every failed direct-play
 * criterion becomes a reason code so the player can say why.
 */

import type {
	AudioStreamFacts,
	DeviceProfileInput,
	PlaybackDecision,
	PlaybackMethod,
	PlaybackReason,
	StreamInventory,
	SubtitleDelivery,
	SubtitleStreamFacts,
	VideoStreamFacts
} from '#lib/types/playback.js';
import {
	DEFAULT_VIDEO_MAX_BIT_DEPTH,
	resolveProfile,
	type ResolvedProfile
} from './device-profile.js';
import { languageMatches } from '#lib/server/languages/audio-preference.js';

export interface DecideOptions {
	/** Explicit audio stream index; omitted = auto-select. */
	audioTrackIndex?: number;
	/** Explicit subtitle stream index; null disables subtitles, omitted = auto. */
	subtitleTrackIndex?: number | null;
	/** Preferred audio language (e.g. `en`, `eng`); used before the default flag. */
	preferredAudioLanguage?: string;
	/** False: never pick image subtitles by itself, as showing them re-encodes the video. */
	subtitleBurnIn?: boolean;
	/** Client quality cap in bits per second; tightens both bitrate ceilings. */
	maxBitrate?: number;
	/** Direct play failed on the client; force remux/transcode for the retry. */
	forceTranscode?: boolean;
	/** Convert the audio of a session even when it could be copied. */
	convertAudio?: boolean;
	/** Re-encode the video of a session even when it could be copied. */
	convertVideo?: boolean;
}

/** Video codecs that can be copied into fMP4 (CMAF) without re-encoding. */
const FMP4_COPY_VIDEO = new Set(['h264', 'hevc', 'av1']);
/** Audio codecs we copy into fMP4 HLS; anything else is transcoded. */
const FMP4_COPY_AUDIO = new Set(['aac', 'ac3', 'eac3', 'opus']);

const TEXT_SUBTITLE_CODECS = new Set(['subrip', 'ass', 'ssa', 'webvtt', 'mov_text', 'text']);

/** Whether a subtitle track can be converted to WebVTT (as opposed to a bitmap track). */
export function isTextSubtitleCodec(codec: string): boolean {
	return TEXT_SUBTITLE_CODECS.has(codec);
}

/** Map the stored HDR display name to the canonical categories a profile lists. */
export function hdrCategories(hdr?: string): string[] {
	if (!hdr) return [];
	const s = hdr.toLowerCase();
	const out: string[] = [];
	if (s.includes('dolby vision')) out.push('dv');
	if (s.includes('hdr10+')) out.push('hdr10plus');
	else if (s.includes('hdr10')) out.push('hdr10');
	if (s.includes('hlg')) out.push('hlg');
	if (out.length === 0 && (s.includes('hdr') || s.includes('pq10'))) out.push('hdr10');
	return out;
}

function audioChannelsAllowed(track: AudioStreamFacts, profile: ResolvedProfile): boolean {
	const limit = profile.audioLimits[track.codec]?.maxChannels;
	if (limit === undefined || track.channels === undefined) return true;
	return track.channels <= limit;
}

function isAudioDecodable(track: AudioStreamFacts, profile: ResolvedProfile): boolean {
	return profile.decodeAudioCodecs.has(track.codec) && audioChannelsAllowed(track, profile);
}

function pickAudioTrack(
	tracks: AudioStreamFacts[],
	profile: ResolvedProfile,
	options: DecideOptions
): AudioStreamFacts | null {
	if (options.audioTrackIndex !== undefined) {
		return tracks.find((track) => track.index === options.audioTrackIndex) ?? null;
	}
	if (tracks.length === 0) return null;

	const preferredLanguage = options.preferredAudioLanguage;
	const matchesPreferred = (language?: string) =>
		preferredLanguage !== undefined && languageMatches(language, preferredLanguage);
	const ordered = tracks
		.map((track, order) => ({ track, order }))
		.sort((a, b) => {
			const prefDiff =
				Number(matchesPreferred(b.track.language)) - Number(matchesPreferred(a.track.language));
			if (prefDiff !== 0) return prefDiff;
			const defaultDiff = Number(b.track.default) - Number(a.track.default);
			if (defaultDiff !== 0) return defaultDiff;
			return a.order - b.order;
		})
		.map((entry) => entry.track);

	// Prefer a track the device can decode so the default audio never forces a
	// transcode when a compatible track exists.
	return ordered.find((track) => isAudioDecodable(track, profile)) ?? ordered[0];
}

function pickSubtitleTrack(
	tracks: SubtitleStreamFacts[],
	options: DecideOptions
): SubtitleStreamFacts | null {
	if (options.subtitleTrackIndex === null) return null;
	if (options.subtitleTrackIndex !== undefined) {
		return tracks.find((track) => track.index === options.subtitleTrackIndex) ?? null;
	}
	const picked =
		tracks.find((track) => track.forced) ?? tracks.find((track) => track.default) ?? null;
	if (!picked || options.subtitleBurnIn !== false || TEXT_SUBTITLE_CODECS.has(picked.codec)) {
		return picked;
	}
	// A text track of the same language and kind says the same thing.
	return (
		tracks.find(
			(track) =>
				TEXT_SUBTITLE_CODECS.has(track.codec) &&
				picked.language !== undefined &&
				track.language === picked.language &&
				track.forced === picked.forced
		) ?? null
	);
}

/**
 * Audio track a direct-played file will actually decode: the container default
 * (falling back to the first audio track). A `<video>` element plays that
 * track, it cannot select an arbitrary embedded one without a remux.
 */
function defaultAudioTrackIndex(tracks: AudioStreamFacts[]): number | null {
	if (tracks.length === 0) return null;
	return (tracks.find((track) => track.default) ?? tracks[0]).index;
}

type SubtitleProfileMethod = 'none' | 'embed' | 'external' | 'burnIn';

function resolveSubtitleMethod(
	track: SubtitleStreamFacts | null,
	profile: ResolvedProfile
): SubtitleProfileMethod {
	if (!track) return 'none';
	if (profile.subtitles.length === 0) return 'burnIn';

	const exact = profile.subtitles.find((entry) => entry.format === track.codec);
	if (exact) return exact.method;

	// Text tracks can always be converted to WebVTT when the client renders VTT.
	if (TEXT_SUBTITLE_CODECS.has(track.codec)) {
		const vtt = profile.subtitles.find((entry) => entry.format === 'webvtt');
		if (vtt) return vtt.method;
	}
	return 'burnIn';
}

/** Subtitle delivery on a direct-played file (the original container bytes). */
function deliveryForDirect(
	method: SubtitleProfileMethod,
	track: SubtitleStreamFacts | null
): SubtitleDelivery {
	if (method === 'burnIn') return 'burn-in';
	if (method === 'embed') return 'embed';
	if (method === 'external') {
		// Only text tracks can become a WebVTT sidecar; bitmap tracks the
		// client asked to render itself have to be burned in by the server.
		return track && TEXT_SUBTITLE_CODECS.has(track.codec) ? 'sidecar' : 'burn-in';
	}
	return 'none';
}

/**
 * Subtitle delivery inside an HLS session. The fMP4 output carries no
 * subtitle streams (`-sn`), so an `embed` request falls back to a WebVTT
 * sidecar for text tracks and burn-in for bitmaps.
 */
function deliveryForHls(
	method: SubtitleProfileMethod,
	track: SubtitleStreamFacts | null
): SubtitleDelivery {
	if (method === 'burnIn') return 'burn-in';
	if (method === 'embed' || method === 'external') {
		return track && TEXT_SUBTITLE_CODECS.has(track.codec) ? 'sidecar' : 'burn-in';
	}
	return 'none';
}

interface VideoEvaluation {
	codecSupported: boolean;
	limits: {
		maxBitDepth: number;
		hdr: string[];
		maxWidth?: number;
		maxHeight?: number;
		maxFramerate?: number;
	};
	bitDepthOk: boolean;
	hdrOk: boolean;
	resolutionOk: boolean;
	framerateOk: boolean;
	copyable: boolean;
	scale: { width: number; height: number } | null;
	hdrCategories: string[];
}

function fitWithin(
	width: number,
	height: number,
	maxWidth: number,
	maxHeight: number
): { width: number; height: number } {
	const ratio = Math.min(maxWidth / width, maxHeight / height, 1);
	const even = (value: number) => Math.max(2, Math.round(value / 2) * 2);
	return {
		width: Math.min(even(width * ratio), maxWidth - (maxWidth % 2)),
		height: Math.min(even(height * ratio), maxHeight - (maxHeight % 2))
	};
}

function evaluateVideo(video: VideoStreamFacts, profile: ResolvedProfile): VideoEvaluation {
	const codecSupported = profile.decodeVideoCodecs.has(video.codec);
	const limits = profile.videoLimits[video.codec] ?? {
		maxBitDepth: DEFAULT_VIDEO_MAX_BIT_DEPTH,
		hdr: []
	};
	const bitDepthOk = (video.bitDepth ?? 8) <= limits.maxBitDepth;
	const categories = hdrCategories(video.hdr);
	const hdrOk = categories.every((category) => limits.hdr.includes(category));
	const resolutionOk =
		!limits.maxWidth ||
		!limits.maxHeight ||
		!video.width ||
		!video.height ||
		(video.width <= limits.maxWidth && video.height <= limits.maxHeight);
	const scale =
		!resolutionOk && limits.maxWidth && limits.maxHeight && video.width && video.height
			? fitWithin(video.width, video.height, limits.maxWidth, limits.maxHeight)
			: null;
	const framerateOk =
		limits.maxFramerate === undefined ||
		video.fps === undefined ||
		video.fps <= limits.maxFramerate + 0.01;

	return {
		codecSupported,
		limits,
		bitDepthOk,
		hdrOk,
		resolutionOk,
		framerateOk,
		copyable: FMP4_COPY_VIDEO.has(video.codec),
		scale,
		hdrCategories: categories
	};
}

function minDefined(...values: Array<number | undefined>): number | undefined {
	const defined = values.filter((value): value is number => value !== undefined);
	return defined.length === 0 ? undefined : Math.min(...defined);
}

/**
 * Decide how to play `inventory` on `profile`.
 * Throws when the inventory carries no video stream - callers only pass real
 * video files.
 */
export function decidePlayback(
	inventory: StreamInventory,
	profileInput: DeviceProfileInput,
	options: DecideOptions = {}
): PlaybackDecision {
	const profile = resolveProfile(profileInput);
	const video = inventory.video;
	if (!video) throw new Error('Stream inventory has no video stream');

	const audioTrack = pickAudioTrack(inventory.audio, profile, options);
	const subtitleTrack = pickSubtitleTrack(inventory.subtitle, options);
	const subtitleMethod = resolveSubtitleMethod(subtitleTrack, profile);
	const directSubtitleDelivery = deliveryForDirect(subtitleMethod, subtitleTrack);
	const defaultAudioIndex = defaultAudioTrackIndex(inventory.audio);
	// A direct-played `<video>` plays the container's default audio track; a
	// different selection (preferred language, explicit index) needs a remux.
	const audioTrackSelectable = audioTrack === null || audioTrack.index === defaultAudioIndex;

	const streamingCap = minDefined(profile.maxStreamingBitrate, options.maxBitrate);
	const staticCap = minDefined(
		profile.maxStaticBitrate ?? profile.maxStreamingBitrate,
		options.maxBitrate
	);
	const fileBitrate = inventory.bitrate ?? video.bitrate;
	const bitrateOk =
		fileBitrate === undefined || staticCap === undefined || fileBitrate <= staticCap;

	const evaluation = evaluateVideo(video, profile);

	const containerEntries = profile.directPlay.filter((entry) => entry.type === 'video');
	const containerAccepted = containerEntries.some((entry) =>
		entry.containers.includes(inventory.container)
	);
	const directEntry = containerEntries.find(
		(entry) =>
			entry.containers.includes(inventory.container) &&
			entry.videoCodecs.includes(video.codec) &&
			(!audioTrack || entry.audioCodecs.includes(audioTrack.codec))
	);
	const audioAccepted =
		!audioTrack ||
		(profile.decodeAudioCodecs.has(audioTrack.codec) && audioChannelsAllowed(audioTrack, profile));

	const reasons: PlaybackReason[] = [];
	if (!containerAccepted) reasons.push('container-unsupported');
	if (!evaluation.codecSupported) {
		reasons.push('video-codec-unsupported');
	} else {
		if (!evaluation.bitDepthOk) reasons.push('video-bit-depth-unsupported');
		if (!evaluation.hdrOk) reasons.push('video-hdr-unsupported');
		if (!evaluation.resolutionOk) reasons.push('video-resolution-unsupported');
		if (!evaluation.framerateOk) reasons.push('video-framerate-unsupported');
	}
	if (audioTrack) {
		if (!profile.decodeAudioCodecs.has(audioTrack.codec)) {
			reasons.push('audio-codec-unsupported');
		} else if (!audioChannelsAllowed(audioTrack, profile)) {
			reasons.push('audio-channels-unsupported');
		}
	}
	if (audioTrack && !audioTrackSelectable) reasons.push('audio-track-unsupported');
	if (!bitrateOk) reasons.push('bitrate-exceeds-cap');
	if (directSubtitleDelivery === 'burn-in') reasons.push('subtitle-burn-in-required');

	const directEligible =
		directEntry !== undefined &&
		evaluation.codecSupported &&
		evaluation.bitDepthOk &&
		evaluation.hdrOk &&
		evaluation.resolutionOk &&
		evaluation.framerateOk &&
		audioAccepted &&
		audioTrackSelectable &&
		bitrateOk &&
		directSubtitleDelivery !== 'burn-in';

	if (directEligible && !options.forceTranscode) {
		return {
			method: 'direct',
			reasons: [],
			video: { action: 'copy', sourceCodec: video.codec, hdrToSdr: false, scale: null },
			audio: {
				trackIndex: audioTrack?.index ?? null,
				action: 'copy',
				sourceCodec: audioTrack?.codec,
				channels: audioTrack?.channels
			},
			subtitle: {
				trackIndex: subtitleTrack?.index ?? null,
				delivery: directSubtitleDelivery,
				codec: subtitleTrack?.codec
			}
		};
	}

	// A direct play that failed on the client retries through a session; say
	// why (Jellyfin's DirectPlayError) instead of inventing a codec reason.
	if (directEligible && options.forceTranscode) reasons.push('direct-play-error');

	// A failed per-entry combination with no individual reason still needs to
	// explain itself.
	if (reasons.length === 0) reasons.push('container-unsupported');

	// Remux copies video; transcode re-encodes when the video itself cannot be
	// played or the stream must fit under the streaming cap / burn in subtitles.
	const hlsSubtitleDelivery = deliveryForHls(subtitleMethod, subtitleTrack);
	if (hlsSubtitleDelivery === 'burn-in' && !reasons.includes('subtitle-burn-in-required')) {
		reasons.push('subtitle-burn-in-required');
	}
	const videoTooLarge =
		fileBitrate !== undefined && streamingCap !== undefined && fileBitrate > streamingCap;
	const needsVideoTranscode =
		options.convertVideo ||
		!evaluation.codecSupported ||
		!evaluation.copyable ||
		!evaluation.bitDepthOk ||
		!evaluation.hdrOk ||
		!evaluation.resolutionOk ||
		!evaluation.framerateOk ||
		hlsSubtitleDelivery === 'burn-in' ||
		videoTooLarge;
	const method: PlaybackMethod = needsVideoTranscode ? 'transcode' : 'remux';

	let audioAction: 'copy' | 'transcode' = 'copy';
	let audioTargetCodec: string | undefined;
	let targetChannels: number | undefined;
	if (audioTrack) {
		const copyable =
			!options.convertAudio &&
			isAudioDecodable(audioTrack, profile) &&
			FMP4_COPY_AUDIO.has(audioTrack.codec);
		if (!copyable) {
			audioAction = 'transcode';
			audioTargetCodec = profile.transcodeVideo?.audioCodec;
			const channelCap = profile.transcodeVideo?.maxAudioChannels ?? 2;
			targetChannels = Math.min(audioTrack.channels ?? 2, channelCap);
		}
	}

	let videoTargetCodec: string | undefined;
	let hdrToSdr = false;
	let scale: { width: number; height: number } | null = null;
	if (method === 'transcode') {
		videoTargetCodec = profile.transcodeVideo?.videoCodec;
		hdrToSdr = !evaluation.hdrOk && evaluation.hdrCategories.length > 0;
		// A codec the device cannot decode is rescaled to the profile's declared
		// limit for the source codec when one exists; otherwise copy the source size.
		scale = evaluation.scale;
	}

	// Profile 5 has no other picture and profile 8 is a single layer. Profile 7
	// carries a second layer that clients do not take in this form: it stays HDR10.
	const categories = evaluation.hdrCategories;
	const dolbyVision =
		method === 'remux' &&
		video.codec === 'hevc' &&
		categories.includes('dv') &&
		(categories.length === 1 || video.dolbyVisionProfile === 8);

	return {
		method,
		reasons,
		video: {
			action: method === 'transcode' ? 'transcode' : 'copy',
			sourceCodec: video.codec,
			targetCodec: videoTargetCodec,
			hdrToSdr,
			...(dolbyVision && { dolbyVision }),
			scale,
			maxBitrate: method === 'transcode' ? streamingCap : undefined
		},
		audio: {
			trackIndex: audioTrack?.index ?? null,
			action: audioAction,
			sourceCodec: audioTrack?.codec,
			targetCodec: audioTargetCodec,
			channels: audioTrack?.channels,
			targetChannels
		},
		subtitle: {
			trackIndex: subtitleTrack?.index ?? null,
			delivery: hlsSubtitleDelivery,
			codec: subtitleTrack?.codec
		}
	};
}
