/**
 * An artist's photo, fetched once and kept.
 *
 * Deezer's own artist picture is the first choice; a MusicBrainz-linked
 * Wikipedia photo is the fallback when Deezer has no confident match. Either
 * way the bytes are stored under DATA_DIR, not hotlinked - a Wikipedia image
 * URL in particular is a Wikimedia Commons file that can be renamed or
 * deleted out from under a direct link, and repeated hotlinking is exactly
 * the load Commons asks bots and apps not to put on it.
 */

import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createChildLogger } from '#lib/logging/index.js';

const logger = createChildLogger({ module: 'ArtistImageCache', logDomain: 'streams' });

const MAX_BYTES = 8 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 15_000;
/** An artist with no photo today usually has none tomorrow either. */
const MISS_TTL_MS = 24 * 60 * 60 * 1000;
const MISS_SUFFIX = '.missing';

export interface ArtistImage {
	body: Uint8Array<ArrayBuffer>;
	contentType: string;
}

let resolved: { key: string; dir: string } | null = null;
function cacheDir(): string {
	const key = process.env.DATA_DIR || 'data';
	if (resolved?.key !== key) {
		resolved = { key, dir: join(key, 'music-artist-images') };
	}
	return resolved.dir;
}

function sniffContentType(body: Uint8Array): string | null {
	if (body.length >= 3 && body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff)
		return 'image/jpeg';
	if (
		body.length >= 8 &&
		body[0] === 0x89 &&
		body[1] === 0x50 &&
		body[2] === 0x4e &&
		body[3] === 0x47
	) {
		return 'image/png';
	}
	if (body.length >= 12) {
		const head = Buffer.from(body.buffer, body.byteOffset, 12).toString('ascii', 0, 12);
		if (head.startsWith('RIFF') && head.endsWith('WEBP')) return 'image/webp';
	}
	return null;
}

async function readCached(key: string): Promise<ArtistImage | null> {
	try {
		const body = new Uint8Array(await readFile(join(cacheDir(), key)));
		const contentType = sniffContentType(body);
		return contentType ? { body, contentType } : null;
	} catch {
		return null;
	}
}

async function isKnownMissing(key: string): Promise<boolean> {
	try {
		const info = await stat(join(cacheDir(), key + MISS_SUFFIX));
		return Date.now() - info.mtimeMs < MISS_TTL_MS;
	} catch {
		return false;
	}
}

async function rememberMissing(key: string): Promise<void> {
	try {
		await mkdir(cacheDir(), { recursive: true });
		await writeFile(join(cacheDir(), key + MISS_SUFFIX), '');
	} catch (err) {
		logger.warn({ err, key }, 'Could not record a missing artist image');
	}
}

async function forgetMissing(key: string): Promise<void> {
	await unlink(join(cacheDir(), key + MISS_SUFFIX)).catch(() => {});
}

async function downloadFrom(url: string, key: string): Promise<ArtistImage | null> {
	let response: Response;
	try {
		response = await fetch(url, {
			redirect: 'follow',
			signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
			headers: { accept: 'image/*' }
		});
	} catch (err) {
		logger.debug({ err, url }, 'Artist image request failed');
		return null;
	}
	if (!response.ok) return null;

	const declared = Number(response.headers.get('content-length') ?? 0);
	if (declared > MAX_BYTES) return null;

	const body = new Uint8Array(await response.arrayBuffer());
	const contentType = sniffContentType(body);
	if (!contentType || body.length === 0 || body.length > MAX_BYTES) return null;

	try {
		await mkdir(cacheDir(), { recursive: true });
		const temp = join(cacheDir(), `${key}.${randomUUID()}.part`);
		await writeFile(temp, body);
		await rename(temp, join(cacheDir(), key));
	} catch (err) {
		logger.warn({ err, key }, 'Could not cache artist image');
	}

	return { body, contentType };
}

const inflight = new Map<string, Promise<ArtistImage | null>>();

/**
 * Tries each candidate URL in order (Deezer's picture first, a MusicBrainz/
 * Wikipedia photo second) and caches whichever one answers, under one key per
 * library artist - a rematch or a later-resolved candidate simply overwrites
 * the cached file the next time this is called with the old miss expired.
 */
export function getArtistImage(
	artistId: string,
	candidateUrls: Array<string | null | undefined>
): Promise<ArtistImage | null> {
	const key = `artist-${artistId}`;
	const running = inflight.get(key);
	if (running) return running;

	const task = (async (): Promise<ArtistImage | null> => {
		const cached = await readCached(key);
		if (cached) return cached;
		if (await isKnownMissing(key)) return null;

		for (const url of candidateUrls) {
			if (!url) continue;
			const image = await downloadFrom(url, key);
			if (image) {
				await forgetMissing(key);
				return image;
			}
		}
		await rememberMissing(key);
		return null;
	})().catch((err) => {
		logger.warn({ err, artistId }, 'Artist image lookup failed');
		return null;
	});

	inflight.set(key, task);
	void task.finally(() => inflight.delete(key));
	return task;
}

/** Drop the kept photo and any recorded miss, so the next request fetches again. */
export async function forgetArtistImage(artistId: string): Promise<void> {
	const key = `artist-${artistId}`;
	await Promise.all([unlink(join(cacheDir(), key)).catch(() => {}), forgetMissing(key)]);
}
