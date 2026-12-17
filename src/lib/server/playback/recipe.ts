/**
 * ffmpeg argv builder (pure).
 *
 * Turns a playback decision plus stream indexes into the ffmpeg command that
 * writes fMP4 HLS into a session directory. No I/O here - golden-args tests
 * pin the exact command lines, and the job manager spawns them.
 *
 * Output shape: init.mp4 + seg_00000.m4s ... + main.m3u8. The playlist is
 * written as an EVENT playlist because ffmpeg only writes a VOD playlist once
 * the encode is finished; EVENT grows segment by segment so the player can
 * start after the first segment and the route can tell a segment is complete
 * by its presence in the playlist.
 */

import type { PlaybackDecision } from '#lib/types/playback.js';

export const PLAYLIST_NAME = 'main.m3u8';
export const INIT_SEGMENT_NAME = 'init.mp4';
export const SUBTITLE_SIDECAR_PREFIX = 'sub_';
export const SUBTITLE_SIDECAR_SUFFIX = '.vtt';

export function isSegmentFileName(name: string): boolean {
	return /^seg_\d{5}\.m4s$/.test(name);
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

	if (startSec > 0) args.push('-ss', startSec.toFixed(3));
	args.push('-i', sourcePath);

	const burnIn = decision.subtitle.delivery === 'burn-in' && streams.burnInSubtitleIndex !== null;

	const filters: string[] = [];
	if (decision.video.action === 'transcode') {
		if (decision.video.scale) {
			filters.push(`scale=${decision.video.scale.width}:${decision.video.scale.height}`);
		}
		if (decision.video.hdrToSdr) filters.push(TONEMAP_HDR_TO_SDR);
	}

	if (burnIn) {
		const chain = filters.length > 0 ? filters.join(',') : 'null';
		const filterComplex = `[0:${streams.videoIndex}]${chain}[v0];[v0][0:${streams.burnInSubtitleIndex}]overlay=format=auto,format=yuv420p[v]`;
		args.push('-filter_complex', filterComplex, '-map', '[v]');
	} else {
		args.push('-map', `0:${streams.videoIndex}`);
		if (filters.length > 0) args.push('-vf', filters.join(','));
	}

	if (streams.audioIndex === null) {
		args.push('-an');
	} else {
		args.push('-map', `0:${streams.audioIndex}`);
	}
	args.push('-sn');

	if (decision.video.action === 'transcode') {
		const fps = input.fps && input.fps > 0 ? input.fps : 24;
		const gop = Math.max(1, Math.round(fps * segmentDurationSec));
		args.push(
			'-c:v',
			'libx264',
			'-preset',
			'veryfast',
			'-crf',
			'21',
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
		if (decision.video.maxBitrate) {
			const cap = Math.round(decision.video.maxBitrate);
			args.push('-maxrate', String(cap), '-bufsize', String(cap * 2));
		}
		if (input.threads && input.threads > 0) args.push('-threads', String(input.threads));
	} else {
		args.push('-c:v', 'copy');
		// fMP4/CMAF expects hvc1 for copied HEVC; ffmpeg's default is hev1, which
		// MSE clients (Chromium/WebView) reject. Jellyfin tags it hvc1 too.
		if (decision.video.sourceCodec === 'hevc') args.push('-tag:v', 'hvc1');
	}

	if (streams.audioIndex !== null) {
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
				channels > 2 ? AUDIO_BITRATE_MULTICHANNEL : AUDIO_BITRATE_STEREO
			);
		}
	}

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
		INIT_SEGMENT_NAME,
		'-hls_segment_filename',
		`${workDir}/seg_%05d.m4s`,
		`${workDir}/${PLAYLIST_NAME}`
	);

	return args;
}

/**
 * ffmpeg argv that converts one embedded subtitle stream to a WebVTT sidecar.
 * Cues keep file-time timestamps; an HLS session that starts mid-file gets them
 * rebased by `shiftWebVtt` when the sidecar is served.
 */
export function buildSubtitleExtractArgs(
	sourcePath: string,
	streamIndex: number,
	outPath: string
): string[] {
	return [
		'-nostdin',
		'-hide_banner',
		'-loglevel',
		'error',
		'-y',
		'-i',
		sourcePath,
		'-map',
		`0:${streamIndex}`,
		'-c:s',
		'webvtt',
		'-f',
		'webvtt',
		outPath
	];
}
