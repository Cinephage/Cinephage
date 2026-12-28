/**
 * Hardware-encode probes for transcode sessions: NVENC for NVIDIA cards, VA-API
 * for Intel and AMD ones on Linux.
 *
 * Presence of `h264_nvenc` in `ffmpeg -encoders` is not enough: inside a
 * container the GPU device path/index can be misaligned and NVENC fails at
 * session open ("OpenEncodeSessionEx failed: unsupported device"), and VA-API
 * needs a driver for the card and access to its device. The only honest check
 * is a tiny real encode with the exact encoder options the job will use, so a
 * failed probe silently leaves transcodes on libx264.
 */

import { spawn } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import type { PlaybackSettings } from '#lib/validation/schemas.js';
import { getFfmpegPath } from './ffmpeg.js';
import type { VideoAcceleration } from './recipe.js';
import { TO_QSV, VAAPI_TONEMAP, vaapiBitrate, vaapiDeviceArgs, vaapiEncoderArgs } from './vaapi.js';

export const PROBE_TIMEOUT_MS = 10_000;
const PROBE_TTL_MS = 5 * 60 * 1000;
const RENDER_NODE_DIR = '/dev/dri';
export const INTEL_VENDOR = '0x8086';

export interface TranscodeAccelerationSettings {
	/** `auto` takes the first that works: NVENC, then VA-API. */
	mode: 'auto' | 'nvenc' | 'vaapi' | 'qsv' | 'off';
	gpuIndex: number;
	/** Render node for VA-API; empty = the first one that works. */
	vaapiDevice?: string;
	/** Let the card decode, and convert HDR when it can; both on by default. */
	decode?: boolean;
	tonemap?: boolean;
}

/** What a test encode says about a card. */
export interface CardProbe {
	works: boolean;
	/** VA-API: only the low-power encoder works. */
	lowPower: boolean;
	/** VA-API: encode with B-frames. */
	bFrames: boolean;
	/** VA-API: the driver converts HDR10 to SDR. */
	tonemap: boolean;
	/** What ffmpeg said last when it does not work. */
	error: string | null;
}

const probeCache = new Map<string, { result: Promise<unknown>; checkedAt: number }>();

/** Drop cached probe results (tests, or after the admin changes GPU settings). */
export function clearAccelerationProbeCache(): void {
	probeCache.clear();
}

function cachedProbe<T>(key: string, now: () => number, probe: () => Promise<T>): Promise<T> {
	const cached = probeCache.get(key);
	if (cached && now() - cached.checkedAt < PROBE_TTL_MS) return cached.result as Promise<T>;
	const result = probe();
	probeCache.set(key, { result, checkedAt: now() });
	return result;
}

/** ffmpeg argv for the tiny 256x144 5-frame probe encode. */
export function nvencProbeArgs(gpuIndex: number): string[] {
	const gpu = Number.isFinite(gpuIndex) ? Math.max(0, Math.trunc(gpuIndex)) : 0;
	return [
		'-nostdin',
		'-hide_banner',
		'-loglevel',
		'error',
		'-f',
		'lavfi',
		'-i',
		'color=c=black:s=256x144:r=24:d=0.4',
		'-frames:v',
		'5',
		'-c:v',
		'h264_nvenc',
		'-gpu',
		String(gpu),
		'-preset',
		'p4',
		'-pix_fmt',
		'yuv420p',
		'-f',
		'null',
		'-'
	];
}

const PROBE_SIZE = { width: 320, height: 240 };

/** The same small encode through VA-API. */
export function vaapiProbeArgs(
	device: string,
	encoder: { lowPower: boolean; bFrames: boolean; qsv: boolean }
): string[] {
	return [
		'-nostdin',
		'-hide_banner',
		'-loglevel',
		'error',
		...vaapiDeviceArgs(device),
		'-f',
		'lavfi',
		'-i',
		`color=c=black:s=${PROBE_SIZE.width}x${PROBE_SIZE.height}:r=24:d=0.4`,
		'-vf',
		`format=nv12,hwupload,scale_vaapi=format=nv12${encoder.qsv ? `,${TO_QSV}` : ''}`,
		'-frames:v',
		'5',
		...vaapiEncoderArgs(encoder, 24, vaapiBitrate(PROBE_SIZE, 24, 'balanced')),
		'-f',
		'null',
		'-'
	];
}

/**
 * One light grey HEVC picture that says it is HDR10 and how it was mastered,
 * without which the driver refuses to convert. No ffmpeg filter can make one.
 */
const HDR10_PICTURE =
	'AAAAAUABDAH//wIgAAADAJAAAAMAAAMAPJWYCQAAAAFCAQECIAAAAwCQAAADAAADADygCggPE2WVmkkyvAWoSIBIIAAAAwAgAAADAwEAAAABRAHBcrRiQAAAAU4BkAQD6AGQgAAAAU4BiRgzwobEHUwLuITQPoA9E0BCAJiWgAAAAwAygAAAASgBrx0hXoNA9wFbqmY/scAH9EylBWj6gKlxygUYgSe6oJMNlCAAB7yHAAADAAADAFZA';

/** Converts that picture to SDR on the card and writes it out as raw NV12. */
export function vaapiTonemapProbeArgs(device: string): string[] {
	return [
		'-nostdin',
		'-hide_banner',
		'-loglevel',
		'error',
		...vaapiDeviceArgs(device),
		'-f',
		'hevc',
		'-i',
		`data:application/octet-stream;base64,${HDR10_PICTURE}`,
		'-vf',
		`format=p010le,hwupload,${VAAPI_TONEMAP},hwdownload,format=nv12`,
		'-frames:v',
		'1',
		'-f',
		'rawvideo',
		'-'
	];
}

/**
 * Intel's free driver (Debian's intel-media-va-driver) says it converts HDR but
 * hands back a black picture; only the complete one does it.
 */
function showsPicture(nv12: Buffer): boolean {
	const luma = nv12.subarray(0, PROBE_SIZE.width * PROBE_SIZE.height);
	if (luma.length < PROBE_SIZE.width * PROBE_SIZE.height) return false;
	return luma.reduce((sum, value) => sum + value, 0) / luma.length > 64;
}

interface ProbeRun {
	available: boolean;
	stdout: Buffer;
	stderr: string;
}

function runProbe(ffmpegPath: string, args: string[]): Promise<ProbeRun> {
	return new Promise((resolve) => {
		let settled = false;
		let timer: NodeJS.Timeout | null = null;
		const stdout: Buffer[] = [];
		let stderr = '';
		const finish = (available: boolean) => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			resolve({ available, stdout: Buffer.concat(stdout), stderr });
		};
		let proc: ReturnType<typeof spawn>;
		try {
			proc = spawn(ffmpegPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
		} catch {
			finish(false);
			return;
		}
		proc.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk));
		proc.stderr?.on('data', (chunk: Buffer) => {
			if (stderr.length < 4096) stderr += chunk.toString();
		});
		proc.on('error', () => finish(false));
		timer = setTimeout(() => {
			try {
				proc.kill('SIGKILL');
			} catch {
				// already gone
			}
			finish(false);
		}, PROBE_TIMEOUT_MS);
		timer.unref();
		proc.on('close', (code) => finish(code === 0));
	});
}

function lastLine(text: string): string | null {
	return text.trim().split('\n').at(-1) || null;
}

/** Try the NVENC encoder of a card, at most once in five minutes. */
export function probeNvenc(
	ffmpegPath: string,
	gpuIndex: number,
	now: () => number = Date.now
): Promise<CardProbe> {
	return cachedProbe(`${ffmpegPath}|nvenc|${gpuIndex}`, now, async () => {
		const { available, stderr } = await runProbe(ffmpegPath, nvencProbeArgs(gpuIndex));
		const error = available ? null : lastLine(stderr);
		return { works: available, lowPower: false, bFrames: false, tonemap: false, error };
	});
}

/** Try the VA-API encoders of a card and its HDR conversion, at most once in five minutes. */
export function probeVaapi(
	ffmpegPath: string,
	device: string,
	qsv = false,
	now: () => number = Date.now
): Promise<CardProbe> {
	return cachedProbe(`${ffmpegPath}|${qsv ? 'qsv' : 'vaapi'}|${device}`, now, async () => {
		let error: string | null = null;
		// Older AMD cards have no B-frames, and nobody measured them on recent ones.
		const intel = (await cardVendor(device)) === INTEL_VENDOR;
		for (const lowPower of [false, true]) {
			// Quick Sync refuses what VA-API leaves out: the low-power encoder has none.
			const bFrames = intel && !(qsv && lowPower);
			const encode = await runProbe(ffmpegPath, vaapiProbeArgs(device, { lowPower, bFrames, qsv }));
			if (!encode.available) {
				error ??= lastLine(encode.stderr);
				continue;
			}
			const hdr = await runProbe(ffmpegPath, vaapiTonemapProbeArgs(device));
			const tonemap = hdr.available && showsPicture(hdr.stdout);
			return { works: true, lowPower, bFrames, tonemap, error: null };
		}
		return { works: false, lowPower: false, bFrames: false, tonemap: false, error };
	});
}

/** PCI vendor of the card behind a render node, such as `0x8086`; empty when unknown. */
export function cardVendor(device: string): Promise<string> {
	return readFile(`/sys/class/drm/${basename(device)}/device/vendor`, 'utf8').then(
		(text) => text.trim(),
		() => ''
	);
}

/** The graphics cards of Linux, whatever their make. */
export async function renderNodes(): Promise<string[]> {
	try {
		const names = await readdir(RENDER_NODE_DIR);
		return names
			.filter((name) => /^renderD\d+$/.test(name))
			.sort()
			.map((name) => `${RENDER_NODE_DIR}/${name}`);
	} catch {
		return [];
	}
}

/**
 * Resolve the video encoder acceleration for a transcode job. Returns null
 * (software libx264) when disabled or when the real encode probe fails.
 */
export async function resolveTranscodeAcceleration(
	ffmpegPath: string,
	settings: TranscodeAccelerationSettings,
	now: () => number = () => Date.now()
): Promise<VideoAcceleration | null> {
	const { mode, vaapiDevice, decode = true } = settings;
	if (mode === 'auto' || mode === 'nvenc') {
		const gpuIndex = Number.isFinite(settings.gpuIndex)
			? Math.max(0, Math.trunc(settings.gpuIndex))
			: 0;
		const { works } = await probeNvenc(ffmpegPath, gpuIndex, now);
		if (works) return { encoder: 'nvenc', gpuIndex, decode };
	}
	if (mode === 'auto' || mode === 'vaapi' || mode === 'qsv') {
		const qsv = mode === 'qsv';
		for (const device of vaapiDevice ? [vaapiDevice] : await renderNodes()) {
			const { works, lowPower, bFrames, tonemap } = await probeVaapi(ffmpegPath, device, qsv, now);
			if (!works) continue;
			const convertsHdr = tonemap && (settings.tonemap ?? true);
			const card = { device, lowPower, bFrames, qsv, decode, tonemap: convertsHdr };
			return { encoder: 'vaapi', ...card };
		}
	}
	return null;
}

/** The card that the playback settings lead to; null = the processor. */
export function resolveConfiguredAcceleration(
	settings: PlaybackSettings,
	ffmpegPath = getFfmpegPath()
): Promise<VideoAcceleration | null> {
	return resolveTranscodeAcceleration(ffmpegPath, {
		mode: settings.transcodeAcceleration ?? 'auto',
		gpuIndex: settings.transcodeGpuIndex ?? 0,
		vaapiDevice: settings.transcodeVaapiDevice,
		decode: settings.transcodeHardwareDecode,
		tonemap: settings.transcodeHardwareTonemap
	});
}

/**
 * What to try when a job fails before its first segment: a film can have
 * something the card refuses although the probe passed. Null = software,
 * undefined = nothing left.
 */
export function nextAcceleration(
	failed: VideoAcceleration | null
): VideoAcceleration | null | undefined {
	if (failed === null) return undefined;
	// The driver only converts HDR for films that describe their mastering display.
	if (failed.encoder === 'vaapi' && failed.tonemap) return { ...failed, tonemap: false };
	if (failed.decode) return { ...failed, decode: false };
	return null;
}
