/**
 * ffmpeg arguments for VA-API, the video interface of Intel and AMD graphics
 * on Linux (pure). The card decodes, scales and encodes. A film or a card that
 * cannot do one of these steps falls back to the processor for that step.
 */

export interface VaapiAcceleration {
	encoder: 'vaapi';
	/** Render node, such as `/dev/dri/renderD128`. */
	device: string;
	/** Recent Intel chips only encode through their low-power unit. */
	lowPower: boolean;
	/** The driver converts HDR10 to SDR itself (Intel), for a job: this film too. */
	tonemap: boolean;
}

/** Whether a driver can take the HDR of this film; HLG and plain Dolby Vision are not HDR10. */
export function isHdr10(hdr: string | undefined): boolean {
	return /hdr10|pq/i.test(hdr ?? '');
}

/** ffmpeg takes frames of these formats up to the card; `vaapi` ones are there already. */
const UPLOAD = 'format=nv12|p010le|vaapi,hwupload';

/** Picture quality of a hardware encode against its size, in bits per pixel. */
const BITS_PER_PIXEL = 0.2;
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
	cap?: number
): { target: number; max: number } {
	const pixels = (size.width || 1920) * (size.height || 1080);
	const wanted = Math.max(MIN_BITRATE, Math.round(pixels * Math.min(fps, 60) * BITS_PER_PIXEL));
	const target = cap ? Math.min(wanted, Math.round(cap)) : wanted;
	return { target, max: cap ? Math.round(cap) : target * 2 };
}

export function vaapiEncoderArgs(
	{ lowPower }: Pick<VaapiAcceleration, 'lowPower'>,
	gop: number,
	{ target, max }: { target: number; max: number }
): string[] {
	return [
		'-c:v',
		'h264_vaapi',
		...(lowPower ? ['-low_power', '1'] : []),
		'-profile:v',
		'high',
		'-rc_mode',
		'VBR',
		'-b:v',
		String(target),
		'-maxrate',
		String(max),
		'-bufsize',
		String(max * 2),
		// Every GOP opens with an IDR frame, as the segments of the playlist need.
		'-g',
		String(gop),
		// Older AMD cards have no B-frames.
		'-bf',
		'0'
	];
}

export interface VaapiFilterSteps {
	scale: { width: number; height: number } | null;
	/** `card`, or the filters that convert HDR to SDR on the processor. */
	tonemap: 'card' | { software: string } | null;
	/** Hand the picture back to the processor, to draw subtitles on it. */
	download: boolean;
}

/** From decoded frames, on the card or not, to 8-bit ones ready to encode. */
export function vaapiFilters({ scale, tonemap, download }: VaapiFilterSteps): string[] {
	const size = scale ? `w=${scale.width}:h=${scale.height}:` : '';
	// The card makes the picture smaller first: less left to convert.
	const filters = [UPLOAD, `scale_vaapi=${size}format=${tonemap ? 'p010' : 'nv12'}`];
	if (tonemap === 'card') {
		filters.push('tonemap_vaapi=format=nv12:t=bt709:m=bt709:p=bt709');
	} else if (tonemap) {
		filters.push('hwdownload', 'format=p010le', tonemap.software);
		if (!download) filters.push('format=nv12', 'hwupload');
		return filters;
	}
	if (download) filters.push('hwdownload', 'format=nv12');
	return filters;
}
