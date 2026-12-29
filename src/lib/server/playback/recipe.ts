/**
 * ffmpeg argv builder (pure).
 *
 * Turns a playback decision plus stream indexes into the ffmpeg command that
 * writes fMP4 HLS into a session directory. No I/O here - golden-args tests
 * pin the exact command lines, and the job manager spawns them.
 *
 * Output shape (single rendition): init.mp4 + seg_00000.m4s ... + main.m3u8.
 * Adaptive ladder (transcode only, source above 720p, no burn-in): the same
 * ffmpeg process writes a 720p second rendition (init_low.mp4 + seg_low_*.m4s
 * + low.m3u8) next to the main one; the server serves a master.m3u8 listing
 * both. ffmpeg writes EVENT playlists as internal progress markers; clients
 * receive the static VOD playlists generated up front by `vod-playlist.ts`.
 */

import type { PlaybackDecision, TranscodeQuality } from '#lib/types/playback.js';
import {
	TO_QSV,
	vaapiBitrate,
	vaapiDecodeArgs,
	vaapiDeviceArgs,
	vaapiEncoderArgs,
	vaapiFilters,
	type VaapiAcceleration
} from './vaapi.js';

export const PLAYLIST_NAME = 'main.m3u8';
export const LOW_PLAYLIST_NAME = 'low.m3u8';
export const MASTER_PLAYLIST_NAME = 'master.m3u8';
export const INIT_SEGMENT_NAME = 'init.mp4';
export const LOW_INIT_SEGMENT_NAME = 'init_low.mp4';
export const LOW_SEGMENT_PREFIX = 'seg_low_';
export const SUBTITLE_SIDECAR_PREFIX = 'sub_';
export const SUBTITLE_SIDECAR_SUFFIX = '.vtt';

const SEGMENT_PATTERN = /^seg_(?:low_)?\d{5}\.m4s$/;

export function isSegmentFileName(name: string): boolean {
	return SEGMENT_PATTERN.test(name);
}

export function isLowSegmentFileName(name: string): boolean {
	return /^seg_low_\d{5}\.m4s$/.test(name);
}

/** Segment index encoded in `seg_00012.m4s` or `seg_low_00012.m4s`. */
export function parseSegmentIndex(name: string): number | null {
	const match = name.match(/^seg_(?:low_)?(\d{5})\.m4s$/);
	if (!match) return null;
	const index = Number.parseInt(match[1], 10);
	return Number.isFinite(index) ? index : null;
}

export function subtitleSidecarFileName(streamIndex: number): string {
	return `${SUBTITLE_SIDECAR_PREFIX}${streamIndex}${SUBTITLE_SIDECAR_SUFFIX}`;
}

export function parseSubtitleSidecarFileName(name: string): number | null {
	const match = name.match(/^sub_(\d+)\.vtt$/);
	if (!match) return null;
	const index = Number.parseInt(match[1], 10);
	return Number.isFinite(index) ? index : null;
}

/** Software HDR10/HLG to SDR tone mapping chain (zimg). */
const TONEMAP_HDR_TO_SDR =
	'zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p';

const AUDIO_BITRATE_STEREO = '192k';
const AUDIO_BITRATE_MULTICHANNEL = '320k';
/** Low rendition cap for the adaptive ladder (~2.5 Mbps). */
export const LOW_VARIANT_MAXRATE = 2_500_000;
export const LOW_VARIANT_BUFSIZE = 5_000_000;
export const LOW_VARIANT_HEIGHT = 720;

export interface NvencAcceleration {
	encoder: 'nvenc';
	/** CUDA device index passed to the NVENC encoder (`-gpu N`). */
	gpuIndex: number;
	/** Decode on the card too, whatever it knows. */
	decode: boolean;
}

export type VideoAcceleration = NvencAcceleration | VaapiAcceleration;

/** What each quality means to the encoders that aim for one. */
const ENCODER_QUALITY: Record<TranscodeQuality, { cq: string; x264: string; nvenc: string }> = {
	low: { cq: '25', x264: 'superfast', nvenc: 'p2' },
	balanced: { cq: '21', x264: 'veryfast', nvenc: 'p4' },
	high: { cq: '18', x264: 'fast', nvenc: 'p6' }
};

export interface RecipeStreams {
	/** absolute ffprobe stream index of the video stream */
	videoIndex: number;
	/** absolute ffprobe stream index of the audio stream; null = no audio */
	audioIndex: number | null;
	/** absolute ffprobe stream index to burn in; null = no burn-in */
	burnInSubtitleIndex: number | null;
}

export interface RecipeInput {
	sourcePath: string;
	decision: PlaybackDecision;
	streams: RecipeStreams;
	/** input seek position in seconds (0 = start of file) */
	startSec: number;
	workDir: string;
	/** defaults: 3 s for transcode, 6 s for remux */
	segmentDurationSec?: number;
	threads?: number;
	fps?: number;
	/** Source picture size, which sizes the bitrate of a VA-API encode. */
	videoWidth?: number;
	videoHeight?: number;
	/** Hardware encoder for video transcode; null/undefined = libx264. */
	acceleration?: VideoAcceleration | null;
	/** Picture quality against speed and size; balanced when absent. */
	quality?: TranscodeQuality;
	/** Write a second 720p rendition alongside the main transcode. */
	ladder?: boolean;
}

function frameRate({ fps }: RecipeInput): number {
	return fps && fps > 0 ? fps : 24;
}

/** Filters between the decoder and the encoder, or the subtitles to burn in. */
function videoFilters(
	input: RecipeInput,
	scale: { width: number; height: number } | null,
	burnIn: boolean
): string[] {
	const { video } = input.decision;
	if (video.action !== 'transcode') return [];
	if (input.acceleration?.encoder === 'vaapi') {
		const tonemap = input.acceleration.tonemap ? 'card' : { software: TONEMAP_HDR_TO_SDR };
		return vaapiFilters({
			scale,
			tonemap: video.hdrToSdr ? tonemap : null,
			download: burnIn,
			qsv: input.acceleration.qsv
		});
	}
	const filters: string[] = [];
	if (scale) filters.push(`scale=${scale.width}:${scale.height}`);
	if (video.hdrToSdr) filters.push(TONEMAP_HDR_TO_SDR);
	return filters;
}

function appendVideoCodecArgs(
	args: string[],
	decision: PlaybackDecision,
	input: RecipeInput,
	gop: number,
	variant: 'single' | 'main' | 'low'
): void {
	const low = variant === 'low';
	const quality = input.quality ?? 'balanced';
	const encoder = ENCODER_QUALITY[quality];
	const cq = low ? '28' : encoder.cq;
	if (input.acceleration?.encoder === 'vaapi') {
		const { width, height } = decision.video.scale ?? {
			width: input.videoWidth,
			height: input.videoHeight
		};
		const bitrate = low
			? { target: LOW_VARIANT_MAXRATE, max: LOW_VARIANT_MAXRATE }
			: vaapiBitrate({ width, height }, frameRate(input), quality, decision.video.maxBitrate);
		args.push(...vaapiEncoderArgs(input.acceleration, gop, bitrate));
		return;
	}
	if (input.acceleration?.encoder === 'nvenc') {
		// Hardware H.264: quality-targeted VBR with forced IDR every gop frames
		// so HLS segments stay aligned with the VOD plan.
		args.push(
			'-c:v',
			'h264_nvenc',
			'-gpu',
			String(Math.max(0, Math.trunc(input.acceleration.gpuIndex))),
			'-preset',
			encoder.nvenc,
			'-tune',
			'hq',
			'-rc',
			'vbr',
			'-cq',
			cq,
			'-b:v',
			'0',
			'-profile:v',
			'high',
			'-pix_fmt',
			'yuv420p',
			'-g',
			String(gop),
			'-forced-idr',
			'1',
			'-strict_gop',
			'1',
			'-no-scenecut',
			'1'
		);
	} else {
		args.push(
			'-c:v',
			'libx264',
			'-preset',
			encoder.x264,
			'-crf',
			cq,
			'-profile:v',
			'high',
			'-pix_fmt',
			'yuv420p',
			'-g',
			String(gop),
			'-keyint_min',
			String(gop),
			'-sc_threshold',
			'0'
		);
		if (variant === 'single' && input.threads && input.threads > 0) {
			args.push('-threads', String(input.threads));
		}
	}
	if (low) {
		args.push('-maxrate', String(LOW_VARIANT_MAXRATE), '-bufsize', String(LOW_VARIANT_BUFSIZE));
	} else if (decision.video.maxBitrate) {
		const cap = Math.round(decision.video.maxBitrate);
		args.push('-maxrate', String(cap), '-bufsize', String(cap * 2));
	}
}

function appendAudioMap(args: string[], streams: RecipeStreams): void {
	if (streams.audioIndex === null) args.push('-an');
	else args.push('-map', `0:${streams.audioIndex}`);
}

function appendAudioCodecArgs(
	args: string[],
	decision: PlaybackDecision,
	streams: RecipeStreams
): void {
	if (streams.audioIndex === null) return;
	if (decision.audio.action === 'copy') {
		args.push('-c:a', 'copy');
	} else {
		const codec = decision.audio.targetCodec ?? 'aac';
		const channels = decision.audio.targetChannels ?? 2;
		args.push(
			'-c:a',
			codec,
			'-ac',
			String(channels),
			'-b:a',
			channels > 2 ? AUDIO_BITRATE_MULTICHANNEL : AUDIO_BITRATE_STEREO,
			// A track that starts after the picture would be moved to its start:
			// fill the gap with silence instead.
			'-af',
			'aresample=async=1:first_pts=0'
		);
	}
}

function appendHlsOutput(
	args: string[],
	workDir: string,
	segmentDurationSec: number,
	initName: string,
	segmentPattern: string,
	playlistName: string
): void {
	args.push(
		'-f',
		'hls',
		'-hls_time',
		String(segmentDurationSec),
		'-hls_segment_type',
		'fmp4',
		'-hls_playlist_type',
		'event',
		'-hls_list_size',
		'0',
		'-hls_fmp4_init_filename',
		initName,
		'-hls_segment_filename',
		`${workDir}/${segmentPattern}`,
		`${workDir}/${playlistName}`
	);
}

export function buildFfmpegArgs(input: RecipeInput): string[] {
	const { decision, streams, sourcePath, workDir } = input;
	const method = decision.method;
	if (method === 'direct') {
		throw new Error('Direct play needs no ffmpeg recipe');
	}

	const segmentDurationSec = input.segmentDurationSec ?? (method === 'transcode' ? 3 : 6);
	const startSec = Math.max(0, input.startSec);
	const args: string[] = ['-nostdin', '-hide_banner', '-loglevel', 'warning', '-y'];
	const card = decision.video.action === 'transcode' ? input.acceleration : null;
	const vaapi = card?.encoder === 'vaapi';

	if (vaapi) args.push(...vaapiDeviceArgs(card.device));
	if (card?.decode) {
		// NVENC jobs take the decoded pictures back for the filters.
		args.push(
			...(vaapi
				? vaapiDecodeArgs()
				: ['-hwaccel', 'cuda', '-hwaccel_device', String(card.gpuIndex)])
		);
	}
	if (startSec > 0) args.push('-ss', startSec.toFixed(3));
	args.push('-i', sourcePath);

	const burnIn = decision.subtitle.delivery === 'burn-in' && streams.burnInSubtitleIndex !== null;
	const ladder = input.ladder === true;
	if (ladder) {
		if (method !== 'transcode') throw new Error('Adaptive ladder requires a transcode decision');
		if (burnIn) throw new Error('Adaptive ladder does not support burn-in subtitles');
	}

	const filters = videoFilters(input, decision.video.scale, burnIn);
	const gop = Math.max(1, Math.round(frameRate(input) * segmentDurationSec));

	if (ladder) {
		const mainFilter = filters.length > 0 ? filters.join(',') : null;
		// The card makes each size from the decoded picture.
		const lowFilter = (
			vaapi
				? videoFilters(input, { width: -2, height: LOW_VARIANT_HEIGHT }, false)
				: [...filters, `scale=-2:${LOW_VARIANT_HEIGHT}`]
		).join(',');

		// Main rendition (source resolution / configured scale).
		args.push('-map', `0:${streams.videoIndex}`);
		if (mainFilter) args.push('-vf', mainFilter);
		appendAudioMap(args, streams);
		args.push('-sn');
		appendVideoCodecArgs(args, decision, input, gop, 'main');
		appendAudioCodecArgs(args, decision, streams);
		appendHlsOutput(
			args,
			workDir,
			segmentDurationSec,
			INIT_SEGMENT_NAME,
			'seg_%05d.m4s',
			PLAYLIST_NAME
		);

		// Low rendition (720p, capped bitrate).
		args.push('-map', `0:${streams.videoIndex}`);
		args.push('-vf', lowFilter);
		appendAudioMap(args, streams);
		args.push('-sn');
		appendVideoCodecArgs(args, decision, input, gop, 'low');
		appendAudioCodecArgs(args, decision, streams);
		appendHlsOutput(
			args,
			workDir,
			segmentDurationSec,
			LOW_INIT_SEGMENT_NAME,
			`${LOW_SEGMENT_PREFIX}%05d.m4s`,
			LOW_PLAYLIST_NAME
		);
		return args;
	}

	if (burnIn) {
		const chain = filters.length > 0 ? filters.join(',') : 'null';
		const toCard =
			card?.encoder === 'vaapi' && card.qsv
				? `format=nv12,hwupload,${TO_QSV}`
				: 'format=nv12,hwupload';
		const upload = vaapi ? toCard : 'format=yuv420p';
		const filterComplex = `[0:${streams.videoIndex}]${chain}[v0];[v0][0:${streams.burnInSubtitleIndex}]overlay=format=auto,${upload}[v]`;
		args.push('-filter_complex', filterComplex, '-map', '[v]');
	} else {
		args.push('-map', `0:${streams.videoIndex}`);
		if (filters.length > 0) args.push('-vf', filters.join(','));
	}

	appendAudioMap(args, streams);
	args.push('-sn');

	if (decision.video.action === 'transcode') {
		appendVideoCodecArgs(args, decision, input, gop, 'single');
	} else {
		args.push('-c:v', 'copy');
		// fMP4/CMAF expects hvc1 for copied HEVC; ffmpeg's default is hev1, which
		// MSE clients (Chromium/WebView) reject. Jellyfin tags it hvc1 too.
		// Clients decode hvc1 as plain HEVC, which drops Dolby Vision and turns the
		// picture green and purple when there is no HDR10 one underneath. dvh1 and
		// its configuration box, which ffmpeg only writes in unofficial mode, keep it.
		if (decision.video.dolbyVision) {
			args.push('-tag:v', 'dvh1', '-strict', 'unofficial');
		} else if (decision.video.sourceCodec === 'hevc') {
			args.push('-tag:v', 'hvc1');
		}
	}

	appendAudioCodecArgs(args, decision, streams);
	appendHlsOutput(
		args,
		workDir,
		segmentDurationSec,
		INIT_SEGMENT_NAME,
		'seg_%05d.m4s',
		PLAYLIST_NAME
	);

	return args;
}

export interface SubtitleExtractOutput {
	/** absolute ffprobe stream index */
	streamIndex: number;
	outPath: string;
}

/**
 * ffmpeg argv that converts embedded subtitle streams to WebVTT, one file each.
 * Cues keep file-time timestamps; an HLS session that starts mid-file gets them
 * rebased by `shiftWebVtt` when the sidecar is served.
 */
export function buildSubtitleExtractArgs(
	sourcePath: string,
	outputs: SubtitleExtractOutput[]
): string[] {
	return [
		'-nostdin',
		'-hide_banner',
		'-loglevel',
		'error',
		'-y',
		'-i',
		sourcePath,
		...outputs.flatMap(({ streamIndex, outPath }) => [
			'-map',
			`0:${streamIndex}`,
			'-c:s',
			'webvtt',
			'-f',
			'webvtt',
			outPath
		])
	];
}
