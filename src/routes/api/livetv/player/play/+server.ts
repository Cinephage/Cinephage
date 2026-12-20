/** POST /api/livetv/player/play - open a playback session for one lineup channel. */

import type { RequestHandler } from './$types.js';
import { requireAuth } from '#lib/server/auth/authorization.js';
import { channelLineupService } from '#lib/server/livetv/lineup/index.js';
import { getLiveTvExportBaseUrl } from '#lib/server/livetv/export-urls.js';
import { getPlaySessionService } from '#lib/server/livetv/player/PlaySessionService.js';
import {
	LIVE_PLAY_TOKEN_TTL_SECONDS,
	mintLivePlayToken
} from '#lib/server/livetv/player/play-token.js';
import { joinUrlPath } from '#lib/paths.js';
import { createChildLogger } from '#lib/logging/index.js';

const logger = createChildLogger({ module: 'LiveTvPlayerPlay', logDomain: 'livetv' });

/** Start a native Live TV playback session for a channel */
export const POST: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;
	const user = event.locals.user!;

	let body: { channelId?: unknown };
	try {
		body = (await event.request.json()) as { channelId?: unknown };
	} catch {
		return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
	}
	const channelId = typeof body.channelId === 'string' ? body.channelId.trim() : '';
	if (!channelId) {
		return Response.json({ error: 'channelId is required' }, { status: 400 });
	}

	try {
		const channel = await channelLineupService.getChannelById(channelId);
		if (!channel) return Response.json({ error: 'Channel not found' }, { status: 404 });

		const session = getPlaySessionService().create({
			userId: user.id,
			lineupItemId: channelId,
			ttlMs: LIVE_PLAY_TOKEN_TTL_SECONDS * 1000
		});
		const expiresAtSeconds = Math.floor(session.expiresAt / 1000);
		const { token } = mintLivePlayToken({
			userId: user.id,
			lineupItemId: channelId,
			sessionId: session.id,
			expiresAt: expiresAtSeconds
		});

		const baseUrl = await getLiveTvExportBaseUrl(event.request);
		const url = new URL(
			joinUrlPath(baseUrl, `/api/livetv/stream/${encodeURIComponent(channelId)}`)
		);
		url.searchParams.set('format', 'hls');
		url.searchParams.set('token', token);

		return Response.json({
			sessionId: session.id,
			channelId,
			mode: 'hls',
			url: url.href,
			expiresAt: new Date(expiresAtSeconds * 1000).toISOString()
		});
	} catch (error) {
		logger.error(
			'[API] Failed to open Live TV player playback',
			error instanceof Error ? error : undefined
		);
		return Response.json({ error: 'Failed to start playback' }, { status: 500 });
	}
};
