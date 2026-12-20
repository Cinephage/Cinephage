/** Runs ffmpeg once to convert an embedded text subtitle stream to WebVTT. */

import { spawn, type ChildProcess } from 'node:child_process';
import { rm, stat } from 'node:fs/promises';
import { getFfmpegPath } from './ffmpeg.js';
import { buildSubtitleExtractArgs } from './recipe.js';

export interface SubtitleExtractOptions {
	sourcePath: string;
	/** absolute ffprobe stream index */
	streamIndex: number;
	outPath: string;
	timeoutMs?: number;
	ffmpegPath?: string;
	/** Called with the spawned ffmpeg so the caller can kill it on stop. */
	onSpawn?: (proc: ChildProcess) => void;
}

export interface SubtitleExtractResult {
	ok: boolean;
	error?: string;
}

export function extractSubtitleToVtt(
	options: SubtitleExtractOptions
): Promise<SubtitleExtractResult> {
	const ffmpegPath = options.ffmpegPath ?? getFfmpegPath();
	const args = buildSubtitleExtractArgs(options.sourcePath, options.streamIndex, options.outPath);

	return new Promise((resolve) => {
		let stderr = '';
		let settled = false;
		const timerHolder: { id?: NodeJS.Timeout } = {};

		const finish = (result: SubtitleExtractResult) => {
			if (settled) return;
			settled = true;
			if (timerHolder.id) clearTimeout(timerHolder.id);
			if (!result.ok) {
				void rm(options.outPath, { force: true }).catch(() => undefined);
			}
			resolve(result);
		};

		const proc = spawn(ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
		options.onSpawn?.(proc);
		proc.stderr.on('data', (data: Buffer) => {
			if (stderr.length < 4000) stderr += data.toString();
		});
		timerHolder.id = setTimeout(() => {
			proc.kill('SIGKILL');
			finish({ ok: false, error: 'subtitle extraction timed out' });
		}, options.timeoutMs ?? 30_000);
		proc.on('error', (error) => {
			finish({ ok: false, error: error.message });
		});
		proc.on('close', (code) => {
			if (code !== 0) {
				const lines = stderr
					.trim()
					.split('\n')
					.filter((line) => line.trim().length > 0);
				finish({
					ok: false,
					error: lines[lines.length - 1] || `ffmpeg exited with code ${code}`
				});
				return;
			}
			void stat(options.outPath)
				.then((info) => {
					if (info.size === 0) {
						finish({ ok: false, error: 'empty subtitle output' });
						return;
					}
					finish({ ok: true });
				})
				.catch(() => {
					finish({ ok: false, error: 'subtitle output missing' });
				});
		});
	});
}
