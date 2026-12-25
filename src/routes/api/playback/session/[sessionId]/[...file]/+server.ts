/**
 * GET /api/playback/session/[sessionId]/[...file]
 *
 * Serves one playback session's HLS output and subtitle sidecars:
 *  - main.m3u8          VOD media playlist (waits until ffmpeg started so
 *                       early failures surface, then serves the static plan)
 *  - init.mp4           fMP4 initialization segment
 *  - seg_NNNNN.m4s      media segment (waits until the playlist lists it,
 *                       which proves ffmpeg closed the segment file)
 *  - sub_<index>.vtt    WebVTT sidecar converted from an embedded text track;
 *                       with ?at=<seconds>, just the lines around that
 *                       position, ready before the whole track is
 *
 * Auth: signed-in session cookie and the session must belong to that user.
 * Every request also refreshes the session's idle timer.
 */

import type { RequestHandler } from './$types.js';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { requireAuth } from '#lib/server/auth/authorization.js';
import { getPlaybackManager } from '#lib/server/playback/manager.js';
import {
	INIT_SEGMENT_NAME,
	isSegmentFileName,
	LOW_INIT_SEGMENT_NAME,
	LOW_PLAYLIST_NAME,
	MASTER_PLAYLIST_NAME,
	parseSubtitleSidecarFileName,
	PLAYLIST_NAME
} from '#lib/server/playback/recipe.js';
import { createChildLogger } from '#lib/logging/index.js';

const logger = createChildLogger({ module: 'PlaybackSessionStream', logDomain: 'streams' });

/** A time in seconds, or undefined when absent or not one. */
function parsePosition(value: string | null): number | undefined {
	const seconds = value ? Number(value) : NaN;
	return Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined;
}

async function fileResponse(filePath: string, contentType: string): Promise<Response> {
	try {
		const info = await stat(filePath);
		const stream = createReadStream(filePath);
		return new Response(Readable.toWeb(stream) as ReadableStream, {
			headers: {
				'Content-Type': contentType,
				'Content-Length': String(info.size),
				'Cache-Control': 'no-store'
			}
		});
	} catch {
		return Response.json({ error: 'File not found', code: 'SEGMENT_NOT_FOUND' }, { status: 404 });
	}
}

/** Serve a playback session's stream, subtitle or trickplay resource */
export const GET: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;
	const user = event.locals.user!;

	const manager = getPlaybackManager();
	const sessionId = event.params.sessionId;
	const session = manager.get(sessionId);
	if (!session) {
		return Response.json(
			{ error: 'Playback session not found', code: 'SESSION_NOT_FOUND' },
			{ status: 404 }
		);
	}
	if (session.userId !== user.id) {
		return Response.json({ error: 'Forbidden', code: 'FORBIDDEN' }, { status: 403 });
	}
	manager.touch(sessionId);

	const fileName = event.params.file;
	if (fileName.includes('/')) {
		return Response.json(
			{ error: 'Unknown session file', code: 'FILE_NOT_FOUND' },
			{ status: 404 }
		);
	}

	try {
		if (
			fileName === PLAYLIST_NAME ||
			fileName === LOW_PLAYLIST_NAME ||
			fileName === MASTER_PLAYLIST_NAME
		) {
			const ready = await manager.waitForPlaylist(sessionId);
			if (!ready.ok) {
				return Response.json({ error: ready.error, code: ready.code }, { status: ready.status });
			}
			const playlist = manager.getVodPlaylist(sessionId, fileName);
			if (!playlist.ok) {
				return Response.json(
					{ error: playlist.error, code: playlist.code },
					{ status: playlist.status }
				);
			}
			return new Response(playlist.text, {
				headers: {
					'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
					'Cache-Control': 'no-store'
				}
			});
		}

		if (fileName === INIT_SEGMENT_NAME || fileName === LOW_INIT_SEGMENT_NAME) {
			const result = await manager.waitForInitSegment(sessionId, undefined, fileName);
			if (!result.ok) {
				return Response.json({ error: result.error, code: result.code }, { status: result.status });
			}
			return fileResponse(result.filePath, 'video/mp4');
		}

		if (isSegmentFileName(fileName)) {
			const result = await manager.waitForSegment(sessionId, fileName);
			if (!result.ok) {
				return Response.json({ error: result.error, code: result.code }, { status: result.status });
			}
			return fileResponse(result.filePath, 'video/iso.segment');
		}

		const subtitleIndex = parseSubtitleSidecarFileName(fileName);
		if (subtitleIndex !== null) {
			const result = await manager.getSubtitleVtt(
				sessionId,
				subtitleIndex,
				parsePosition(event.url.searchParams.get('at'))
			);
			if (!result.ok) {
				return Response.json({ error: result.error, code: result.code }, { status: result.status });
			}
			return new Response(result.text, {
				headers: {
					'Content-Type': 'text/vtt; charset=utf-8',
					'Cache-Control': 'no-store'
				}
			});
		}

		return Response.json(
			{ error: 'Unknown session file', code: 'FILE_NOT_FOUND' },
			{ status: 404 }
		);
	} catch (error) {
		logger.error(
			{ sessionId, fileName, err: error instanceof Error ? error : undefined },
			'[API] Playback session stream failed'
		);
		return Response.json({ error: 'Failed to serve playback file' }, { status: 500 });
	}
};
