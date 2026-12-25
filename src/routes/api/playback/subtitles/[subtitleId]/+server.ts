/**
 * GET /api/playback/subtitles/[subtitleId]
 *
 * Serve a library sidecar subtitle (downloaded or extracted) to a signed-in
 * player as WebVTT so the player can attach it as a text track. SRT is
 * converted on the fly; ASS/SSA and unknown formats answer 415 (never serve
 * garbage relabelled as VTT). Session-authenticated like the other playback
 * routes; viewers may read.
 */

import type { RequestHandler } from './$types.js';
import { readFile, stat } from 'node:fs/promises';
import { requireAuth } from '#lib/server/auth/authorization.js';
import { db } from '#lib/server/db/index.js';
import { subtitles } from '#lib/server/db/schema.js';
import { eq } from 'drizzle-orm';
import { resolveStoredSubtitlePath } from '#lib/server/subtitles/subtitle-paths.js';
import { ensureVttFormat } from '#lib/server/streaming/utils/srt-to-vtt.js';

const MAX_SUBTITLE_BYTES = 4 * 1024 * 1024;

/** Serve a stored sidecar subtitle as WebVTT for the player */
export const GET: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	const subtitleId = event.params.subtitleId;
	if (!subtitleId) return new Response('Subtitle id is required', { status: 400 });

	const row = await db.select().from(subtitles).where(eq(subtitles.id, subtitleId)).get();
	if (!row) return new Response('Not found', { status: 404 });

	const fullPath = await resolveStoredSubtitlePath(row);
	if (!fullPath) return new Response('Not found', { status: 404 });

	let fileInfo;
	try {
		fileInfo = await stat(fullPath);
	} catch {
		return new Response('Not found', { status: 404 });
	}
	if (fileInfo.size > MAX_SUBTITLE_BYTES) {
		return new Response('Subtitle too large', { status: 413 });
	}

	let bytes: Buffer;
	try {
		bytes = await readFile(fullPath);
	} catch {
		return new Response('Not found', { status: 404 });
	}
	if (bytes.byteLength > MAX_SUBTITLE_BYTES) {
		return new Response('Subtitle too large', { status: 413 });
	}

	const vtt = ensureVttFormat(bytes.toString('utf8'));
	if (vtt === null) {
		return new Response('Subtitle format cannot be served as WebVTT', { status: 415 });
	}

	return new Response(vtt, {
		headers: {
			'Content-Type': 'text/vtt; charset=utf-8',
			'Cache-Control': 'no-store'
		}
	});
};
