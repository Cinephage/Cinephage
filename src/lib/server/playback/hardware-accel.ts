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
import { readdir } from 'node:fs/promises';
import type { VideoAcceleration } from './recipe.js';
import {
	vaapiBitrate,
	vaapiDeviceArgs,
	vaapiEncoderArgs,
	type VaapiAcceleration
} from './vaapi.js';

export const PROBE_TIMEOUT_MS = 10_000;
const PROBE_TTL_MS = 5 * 60 * 1000;
const RENDER_NODE_DIR = '/dev/dri';

export interface TranscodeAccelerationSettings {
	/** `auto` takes the first that works: NVENC, then VA-API. */
	mode: 'auto' | 'nvenc' | 'vaapi' | 'off';
	gpuIndex: number;
	/** Render node for VA-API; empty = the first one that works. */
	vaapiDevice?: string;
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

function vaapiSourceArgs(device: string, filters: string): string[] {
	return [
		'-nostdin',
		'-hide_banner',
		'-loglevel',
		'error',
		...vaapiDeviceArgs(device),
		'-f',
		'lavfi',
		'-i',
		'color=c=black:s=320x240:r=24:d=0.4',
		'-vf',
		filters,
		'-frames:v',
		'5'
	];
}

/** The same small encode through VA-API. */
export function vaapiProbeArgs(device: string, lowPower: boolean): string[] {
	return [
		...vaapiSourceArgs(device, 'format=nv12,hwupload,scale_vaapi=format=nv12'),
		...vaapiEncoderArgs({ lowPower }, 24, vaapiBitrate({ width: 320, height: 240 }, 24)),
		'-f',
		'null',
		'-'
	];
}

/** Whether the driver converts HDR10 to SDR. */
export function vaapiTonemapProbeArgs(device: string): string[] {
	return [
		...vaapiSourceArgs(
			device,
			'setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc,format=p010le,hwupload,tonemap_vaapi=format=nv12:t=bt709:m=bt709:p=bt709'
		),
		'-f',
		'null',
		'-'
	];
}

function runProbe(
	ffmpegPath: string,
	args: string[]
): Promise<{ available: boolean; stderr: string }> {
	return new Promise((resolve) => {
		let settled = false;
		let timer: NodeJS.Timeout | null = null;
		let stderr = '';
		const finish = (available: boolean) => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			resolve({ available, stderr });
		};
		let proc: ReturnType<typeof spawn>;
		try {
			proc = spawn(ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
		} catch {
			finish(false);
			return;
		}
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

async function probeVaapi(ffmpegPath: string, device: string): Promise<VaapiAcceleration | null> {
	for (const lowPower of [false, true]) {
		const { available } = await runProbe(ffmpegPath, vaapiProbeArgs(device, lowPower));
		if (!available) continue;
		// A driver that can do it gets as far as asking for the description of the
		// mastering display, which a generated picture does not have.
		const hdr = await runProbe(ffmpegPath, vaapiTonemapProbeArgs(device));
		const tonemap = hdr.available || /mastering display/i.test(hdr.stderr);
		return { encoder: 'vaapi', device, lowPower, tonemap };
	}
	return null;
}

async function renderNodes(): Promise<string[]> {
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
	const { mode, vaapiDevice } = settings;
	if (mode === 'auto' || mode === 'nvenc') {
		const gpuIndex = Number.isFinite(settings.gpuIndex)
			? Math.max(0, Math.trunc(settings.gpuIndex))
			: 0;
		const { available } = await cachedProbe(`${ffmpegPath}|nvenc|${gpuIndex}`, now, () =>
			runProbe(ffmpegPath, nvencProbeArgs(gpuIndex))
		);
		if (available) return { encoder: 'nvenc', gpuIndex };
	}
	if (mode === 'auto' || mode === 'vaapi') {
		for (const device of vaapiDevice ? [vaapiDevice] : await renderNodes()) {
			const found = await cachedProbe(`${ffmpegPath}|vaapi|${device}`, now, () =>
				probeVaapi(ffmpegPath, device)
			);
			if (found) return found;
		}
	}
	return null;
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
	return null;
}
