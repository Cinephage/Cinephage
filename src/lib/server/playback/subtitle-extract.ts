/** Runs ffmpeg once to convert embedded text subtitle streams to WebVTT. */

import { spawn, type ChildProcess } from 'node:child_process';
import { getFfmpegPath } from './ffmpeg.js';
import { buildSubtitleExtractArgs, type SubtitleExtractOutput } from './recipe.js';

export interface SubtitleExtractOptions {
	sourcePath: string;
	/** Every stream to write out: one read of the file serves them all. */
	outputs: SubtitleExtractOutput[];
	/** ffmpeg reads the whole file, so this has to follow its size. */
	timeoutMs: number;
	ffmpegPath?: string;
	/** Called with the spawned ffmpeg so the caller can kill it on stop. */
	onSpawn?: (proc: ChildProcess) => void;
}

export interface SubtitleExtractResult {
	ok: boolean;
	error?: string;
}

export function extractSubtitlesToVtt(
	options: SubtitleExtractOptions
): Promise<SubtitleExtractResult> {
	const ffmpegPath = options.ffmpegPath ?? getFfmpegPath();
	const args = buildSubtitleExtractArgs(options.sourcePath, options.outputs);

	return new Promise((resolve) => {
		let stderr = '';
		let timedOut = false;

		const proc = spawn(ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
		options.onSpawn?.(proc);
		proc.stderr.on('data', (data: Buffer) => {
			if (stderr.length < 4000) stderr += data.toString();
		});
		const timer = setTimeout(() => {
			timedOut = true;
			proc.kill('SIGKILL');
		}, options.timeoutMs);
		proc.on('error', (error) => {
			clearTimeout(timer);
			resolve({ ok: false, error: error.message });
		});
		// Resolves once ffmpeg is gone, so the caller can move or delete its files.
		proc.on('close', (code) => {
			clearTimeout(timer);
			if (code === 0) {
				resolve({ ok: true });
				return;
			}
			const lines = stderr
				.trim()
				.split('\n')
				.filter((line) => line.trim().length > 0);
			resolve({
				ok: false,
				error: timedOut
					? 'subtitle extraction timed out'
					: lines[lines.length - 1] || `ffmpeg exited with code ${code}`
			});
		});
	});
}
