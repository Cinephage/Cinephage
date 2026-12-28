/** The graphics cards Cinephage can see and what they can do, for the settings page. */

import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { promisify } from 'node:util';
import type { GraphicsCard } from '#lib/types/playback.js';
import type { PlaybackSettings } from '#lib/validation/schemas.js';
import { getFfmpegPath } from './ffmpeg.js';
import { cardVendor, INTEL_VENDOR, probeNvenc, probeVaapi, renderNodes } from './hardware-accel.js';

const run = promisify(execFile);

const NVIDIA = '0x10de';
const MAKES: Record<string, string> = {
	[INTEL_VENDOR]: 'Intel',
	'0x1002': 'AMD',
	[NVIDIA]: 'NVIDIA'
};

/** `index, name` lines of nvidia-smi. */
export function parseNvidiaCards(csv: string): Array<{ index: number; name: string }> {
	return csv.split('\n').flatMap((line) => {
		const match = /^\s*(\d+)\s*,\s*(.+?)\s*$/.exec(line);
		return match ? [{ index: Number(match[1]), name: match[2] }] : [];
	});
}

async function nvidiaCards(ffmpegPath: string, configured: number): Promise<GraphicsCard[]> {
	let found: Array<{ index: number; name: string }> = [];
	try {
		const query = ['--query-gpu=index,name', '--format=csv,noheader'];
		found = parseNvidiaCards((await run('nvidia-smi', query, { timeout: 5000 })).stdout);
	} catch {
		// Not every container with NVENC has it.
	}
	const listed = found.length > 0;
	if (!listed) found = [{ index: configured, name: 'NVIDIA' }];
	const cards = await Promise.all(
		found.map(async ({ index, name }): Promise<GraphicsCard> => {
			const { works, tonemap, error } = await probeNvenc(ffmpegPath, index);
			const problem = works ? null : 'encode';
			return { encoder: 'nvenc', id: String(index), name, works, tonemap, problem, error };
		})
	);
	return listed ? cards : cards.filter((card) => card.works);
}

async function vaapiCard(
	ffmpegPath: string,
	device: string,
	mode: PlaybackSettings['transcodeAcceleration']
): Promise<GraphicsCard | null> {
	const vendor = await cardVendor(device);
	// NVIDIA cards do not encode through VA-API.
	if (vendor === NVIDIA) return null;
	const card = { encoder: 'vaapi', id: device, name: MAKES[vendor] ?? 'VA-API' } as const;
	const allowed = await access(device, constants.R_OK | constants.W_OK).then(
		() => true,
		() => false
	);
	if (!allowed) return { ...card, works: false, tonemap: false, problem: 'access', error: null };
	const { works, tonemap, error } = await probeVaapi(
		ffmpegPath,
		device,
		mode === 'qsv' && vendor === INTEL_VENDOR
	);
	return { ...card, works, tonemap, problem: works ? null : 'encode', error };
}

export async function listGraphicsCards(settings: PlaybackSettings): Promise<GraphicsCard[]> {
	const ffmpegPath = getFfmpegPath();
	const [nvidia, others] = await Promise.all([
		nvidiaCards(ffmpegPath, settings.transcodeGpuIndex ?? 0),
		renderNodes().then((nodes) =>
			Promise.all(nodes.map((node) => vaapiCard(ffmpegPath, node, settings.transcodeAcceleration)))
		)
	]);
	return [...nvidia, ...others.filter((card) => card !== null)];
}
