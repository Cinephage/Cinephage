/**
 * On-demand stream inventory for library rows that predate `mediaInfo.streams`.
 *
 * The legacy summary in `media_info` carries no stream indexes or subtitle
 * tracks, so a legacy row's synthetic inventory (video index 0, audio index 0)
 * must never reach ffmpeg. Probing the file when playback is negotiated fills
 * the gap without a backfill migration; the result is cached per file path and
 * size for the life of the process.
 */

import { runFFprobe } from '#lib/server/library/ffprobe.js';
import { buildStreamInventory } from '#lib/server/library/stream-inventory.js';
import type { StreamInventory } from '#lib/types/playback.js';

const CACHE_LIMIT = 100;
const cache = new Map<string, StreamInventory>();

function cacheKey(filePath: string, size: number): string {
	return `${filePath}|${size}`;
}

function remember(key: string, inventory: StreamInventory): void {
	if (cache.size >= CACHE_LIMIT) {
		const oldest = cache.keys().next().value;
		if (oldest !== undefined) cache.delete(oldest);
	}
	cache.set(key, inventory);
}

/** Drop cached inventories (tests). */
export function clearStreamInventoryCache(): void {
	cache.clear();
}

/**
 * Return `fallback` unchanged when it already carries real stream tracks;
 * otherwise probe `filePath` and return the probed inventory. Falls back to
 * `fallback` when probing fails or finds no video stream.
 */
export async function resolveStreamInventory(
	filePath: string,
	relativePath: string,
	size: number,
	fallback: StreamInventory
): Promise<StreamInventory> {
	if (!fallback.approximate) return fallback;
	const key = cacheKey(filePath, size);
	const cached = cache.get(key);
	if (cached) return cached;

	const output = await runFFprobe(filePath);
	if (!output) return fallback;
	const probed = buildStreamInventory(output, relativePath);
	if (!probed.video) return fallback;
	remember(key, probed);
	return probed;
}
