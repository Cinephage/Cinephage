/** ffmpeg binary resolution and lightweight capability probe. */

import { spawn } from 'node:child_process';

export const DEFAULT_FFMPEG_PATH = process.env.FFMPEG_PATH || 'ffmpeg';

export interface FfmpegCapabilities {
	available: boolean;
	version: string | null;
	path: string;
}

let cached: FfmpegCapabilities | null = null;

export function getFfmpegPath(): string {
	return process.env.FFMPEG_PATH || DEFAULT_FFMPEG_PATH;
}

export function probeFfmpeg(path = getFfmpegPath()): Promise<FfmpegCapabilities> {
	return new Promise((resolve) => {
		let stdout = '';
		let settled = false;
		const timerHolder: { id?: NodeJS.Timeout } = {};
		const finish = (result: FfmpegCapabilities) => {
			if (settled) return;
			settled = true;
			if (timerHolder.id) clearTimeout(timerHolder.id);
			resolve(result);
		};
		const proc = spawn(path, ['-hide_banner', '-version'], {
			stdio: ['ignore', 'pipe', 'pipe']
		});
		timerHolder.id = setTimeout(() => {
			proc.kill('SIGKILL');
			finish({ available: false, version: null, path });
		}, 5000);
		proc.stdout.on('data', (data: Buffer) => {
			stdout += data.toString();
		});
		proc.on('error', () => finish({ available: false, version: null, path }));
		proc.on('close', (code) => {
			const match = stdout.match(/ffmpeg version (\S+)/);
			finish({ available: code === 0, version: match ? match[1] : null, path });
		});
	});
}

export async function getFfmpegCapabilities(force = false): Promise<FfmpegCapabilities> {
	if (cached && !force) return cached;
	cached = await probeFfmpeg();
	return cached;
}

export function resetFfmpegCapabilitiesCache(): void {
	cached = null;
}
