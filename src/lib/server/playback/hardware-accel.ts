/**
 * NVENC hardware-encode probe for transcode sessions.
 *
 * Presence of `h264_nvenc` in `ffmpeg -encoders` is not enough: inside a
 * container the GPU device path/index can be misaligned and NVENC fails at
 * session open ("OpenEncodeSessionEx failed: unsupported device"). The only
 * honest check is a tiny real encode with the exact encoder + `-gpu` index the
 * job will use, so a failed probe silently leaves transcodes on libx264.
 */

import { spawn } from 'node:child_process';

export const NVENC_PROBE_TIMEOUT_MS = 10_000;
const PROBE_TTL_MS = 5 * 60 * 1000;

export interface TranscodeAccelerationSettings {
	mode: 'auto' | 'off';
	gpuIndex: number;
}

export interface TranscodeAcceleration {
	encoder: 'nvenc';
	gpuIndex: number;
}

interface ProbeCacheEntry {
	available: boolean;
	checkedAt: number;
}

const probeCache = new Map<string, ProbeCacheEntry>();

/** Drop cached probe results (tests, or after the admin changes GPU settings). */
export function clearNvencProbeCache(): void {
	probeCache.clear();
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

function probeNvenc(ffmpegPath: string, gpuIndex: number): Promise<boolean> {
	return new Promise((resolve) => {
		let settled = false;
		let timer: NodeJS.Timeout | null = null;
		const finish = (available: boolean) => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			resolve(available);
		};
		let stdout = '';
		let proc: ReturnType<typeof spawn>;
		try {
			proc = spawn(ffmpegPath, nvencProbeArgs(gpuIndex), {
				stdio: ['ignore', 'pipe', 'pipe']
			});
		} catch {
			resolve(false);
			return;
		}
		proc.stdout?.on('data', (chunk: Buffer) => {
			if (stdout.length < 512) stdout += chunk.toString();
		});
		proc.on('error', () => finish(false));
		timer = setTimeout(() => {
			try {
				proc.kill('SIGKILL');
			} catch {
				// already gone
			}
			finish(false);
		}, NVENC_PROBE_TIMEOUT_MS);
		timer.unref();
		proc.on('close', (code) => finish(code === 0));
	});
}

/**
 * Resolve the video encoder acceleration for a transcode job. Returns null
 * (software libx264) when disabled or when the real encode probe fails.
 */
export async function resolveTranscodeAcceleration(
	ffmpegPath: string,
	settings: TranscodeAccelerationSettings,
	now: () => number = () => Date.now()
): Promise<TranscodeAcceleration | null> {
	if (settings.mode !== 'auto') return null;
	const gpuIndex = Number.isFinite(settings.gpuIndex)
		? Math.max(0, Math.trunc(settings.gpuIndex))
		: 0;
	const key = `${ffmpegPath}|${gpuIndex}`;
	const cached = probeCache.get(key);
	if (cached && now() - cached.checkedAt < PROBE_TTL_MS) {
		return cached.available ? { encoder: 'nvenc', gpuIndex } : null;
	}
	const available = await probeNvenc(ffmpegPath, gpuIndex);
	probeCache.set(key, { available, checkedAt: now() });
	return available ? { encoder: 'nvenc', gpuIndex } : null;
}
