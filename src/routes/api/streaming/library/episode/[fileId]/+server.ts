/**
 * GET/HEAD /api/streaming/library/episode/[fileId]
 *
 * Stream a local episode file directly from disk with HTTP Range support.
 * Resolves the file by database ID, never by raw path and validates the
 * resolved absolute path is within a configured root folder before opening it.
 *
 * Auth: a streaming/main API key (x-api-key header or ?api_key= query param,
 * validated by hooks) or a signed-in Cinephage session cookie. Keyed requests
 * stay token-only in hooks; cookie-only GET/HEAD requests use the session path.
 */

import type { RequestHandler } from './$types';
import {
	isStreamShortcut,
	resolveLocalLibraryFile
} from '#lib/server/library/local-file-resolver.js';
import { serveLocalFile } from '#lib/server/streaming/local-file.js';
import { getPlaybackManager } from '#lib/server/playback/manager.js';
import { createChildLogger } from '#lib/logging/index.js';

const logger = createChildLogger({
	logDomain: 'streams' as const,
	component: 'LocalEpisodeStream'
});

async function resolveFile(
	fileId: string
): Promise<{ absolutePath: string; size: number; contentType: string } | null> {
	const file = await resolveLocalLibraryFile('episode', fileId);
	if (!file) {
		logger.warn(
			{ fileId },
			'[LocalEpisodeStream] File not found or outside managed root - rejecting'
		);
		return null;
	}
	if (isStreamShortcut(file)) {
		logger.warn({ fileId }, '[LocalEpisodeStream] Refusing to serve a .strm shortcut file');
		return null;
	}
	return { absolutePath: file.absolutePath, size: file.size, contentType: file.contentType };
}

export const GET: RequestHandler = async (event) => {
	// Accept a streaming/main API key (validated by hooks) or an authenticated session
	if (!event.locals.apiKey && !event.locals.user) {
		return new Response('Unauthorized', { status: 401 });
	}

	const { params, request } = event;
	const { fileId } = params;
	getPlaybackManager().touchDirect('episode', fileId, event.locals.user?.id ?? null);

	const file = await resolveFile(fileId);
	if (!file) {
		return new Response('Not found', { status: 404 });
	}

	return serveLocalFile(request, file);
};

export const HEAD: RequestHandler = async (event) => {
	if (!event.locals.apiKey && !event.locals.user) {
		return new Response(null, { status: 401 });
	}

	const { params } = event;
	const { fileId } = params;
	getPlaybackManager().touchDirect('episode', fileId, event.locals.user?.id ?? null);

	const file = await resolveFile(fileId);
	if (!file) {
		return new Response(null, { status: 404 });
	}

	return new Response(null, {
		status: 200,
		headers: {
			'Content-Type': file.contentType,
			'Content-Length': String(file.size),
			'Accept-Ranges': 'bytes'
		}
	});
};
