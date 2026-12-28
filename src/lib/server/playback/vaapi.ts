/**
 * ffmpeg arguments for VA-API, the video interface of Intel and AMD graphics
 * on Linux (pure). The card decodes, scales and encodes. A film or a card that
 * cannot do one of these steps falls back to the processor for that step.
 */

import type { TranscodeQuality } from '#lib/types/playback.js';

export interface VaapiAcceleration {
	encoder: 'vaapi';
	/** Render node, such as `/dev/dri/renderD128`. */
	device: string;
	/** Recent Intel chips only encode through their low-power unit. */
	lowPower: boolean;
	/** Use B-frames: a better picture for the same bitrate. */
	bFrames: boolean;
	/** Encode through Quick Sync, which works on top of VA-API on recent Intel chips. */
	qsv?: boolean;
	/** Decode on the card too, whatever it knows. */
	decode: boolean;
	/** The driver converts HDR10 to SDR itself (Intel), for a job: this film too. */
	tonemap: boolean;
}

/**
 * Whether a driver can take the HDR of this film. It needs the description of
 * the mastering display that comes with HDR10: PQ10, HLG and plain Dolby Vision
 * have none.
 */
export function isHdr10(hdr: string | undefined): boolean {
	return /hdr10/i.test(hdr ?? '');
}

/** ffmpeg takes frames of these formats up to the card; `vaapi` ones are there already. */
const UPLOAD = 'format=nv12|p010le|vaapi,hwupload';

/** Bits per pixel for each quality: VA-API has none that every driver knows. */
const BITS_PER_PIXEL: Record<TranscodeQuality, number> = { low: 0.12, balanced: 0.2, high: 0.3 };
const MIN_BITRATE = 1_500_000;

/** Opens the card, for the filters as well. */
export function vaapiDeviceArgs(device: string): string[] {
	return ['-init_hw_device', `vaapi=gpu:${device}`, '-filter_hw_device', 'gpu'];
}

/** Input options: ffmpeg decodes in software what the card does not know. */
export function vaapiDecodeArgs(): string[] {
	return ['-hwaccel', 'vaapi', '-hwaccel_device', 'gpu', '-hwaccel_output_format', 'vaapi'];
}

/**
 * Not every driver has a constant-quality mode, all have a variable bitrate:
 * aim for one that suits the picture, within the cap.
 */
export function vaapiBitrate(
	size: { width?: number; height?: number },
	fps: number,
	quality: TranscodeQuality,
	cap?: number
): { target: number; max: number } {
	const pixels = (size.width || 1920) * (size.height || 1080);
	const wanted = Math.max(
		MIN_BITRATE,
		Math.round(pixels * Math.min(fps, 60) * BITS_PER_PIXEL[quality])
	);
	const target = cap ? Math.min(wanted, Math.round(cap)) : wanted;
	return { target, max: cap ? Math.round(cap) : target * 2 };
}

export function vaapiEncoderArgs(
	{ lowPower, bFrames, qsv }: Pick<VaapiAcceleration, 'lowPower' | 'bFrames' | 'qsv'>,
	gop: number,
	{ target, max }: { target: number; max: number }
): string[] {
	// A second level of B-frames, under the name that each encoder has for it.
	const pyramid = qsv ? ['-b_strategy', '1'] : ['-b_depth', '2'];
	return [
		'-c:v',
		qsv ? 'h264_qsv' : 'h264_vaapi',
		...(lowPower ? ['-low_power', '1'] : []),
		'-profile:v',
		'high',
		...(qsv ? [] : ['-rc_mode', 'VBR']),
		'-b:v',
		String(target),
		'-maxrate',
		String(max),
		'-bufsize',
		String(max * 2),
		// Every GOP opens with an IDR frame, as the segments of the playlist need.
		'-g',
		String(gop),
		// ffmpeg leaves them out when the driver says that it has none.
		...(bFrames ? ['-bf', '3', ...pyramid] : ['-bf', '0'])
	];
}

/**
 * HDR10 to SDR by the driver. Intel's result is darker than the conversion on
 * the processor; the added brightness makes them the same.
 */
export const VAAPI_TONEMAP = 'procamp_vaapi=b=16,tonemap_vaapi=format=nv12:t=bt709:m=bt709:p=bt709';

/** Hands pictures of VA-API to Quick Sync without a copy. */
export const TO_QSV = 'hwmap=derive_device=qsv,format=qsv';

export interface VaapiFilterSteps {
	scale: { width: number; height: number } | null;
	/** `card`, or the filters that convert HDR to SDR on the processor. */
	tonemap: 'card' | { software: string } | null;
	/** Hand the picture back to the processor, to draw subtitles on it. */
	download: boolean;
	/** Quick Sync encodes the pictures. */
	qsv?: boolean;
}

/** From decoded frames, on the card or not, to 8-bit ones ready to encode. */
export function vaapiFilters({ scale, tonemap, download, qsv }: VaapiFilterSteps): string[] {
	const size = scale ? `w=${scale.width}:h=${scale.height}:` : '';
	// The card makes the picture smaller first: less left to convert.
	const filters = [UPLOAD, `scale_vaapi=${size}format=${tonemap ? 'p010' : 'nv12'}`];
	if (tonemap === 'card') {
		filters.push(VAAPI_TONEMAP);
	} else if (tonemap) {
		filters.push('hwdownload', 'format=p010le', tonemap.software);
		if (download) return filters;
		filters.push('format=nv12', 'hwupload');
	}
	if (download) filters.push('hwdownload', 'format=nv12');
	else if (qsv) filters.push(TO_QSV);
	return filters;
}
