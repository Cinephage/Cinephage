/**
 * The live streams a tab reads through its one shared connection,
 * `GET /api/live` (see live-source.ts). Shared by the client and the server.
 */

import { stripBase } from '#lib/paths.js';

/** Streams one shared connection may carry. A tab uses about five. */
export const MAX_LIVE_STREAMS = 12;

/** Sent for one stream of the connection when it was refused or has ended. */
export const LIVE_STREAM_FAILED = 'live-stream-failed';

const LIVE_STREAMS = [
	/^\/api\/activity\/stream$/,
	/^\/api\/dashboard\/stream$/,
	/^\/api\/library\/scan\/status$/,
	/^\/api\/library\/(?:movies|series)\/[\w-]+\/stream$/,
	/^\/api\/livetv\/(?:accounts|channels|epg)\/stream$/,
	/^\/api\/media-server-stats\/sync\/status$/,
	/^\/api\/requests\/stream$/,
	/^\/api\/settings\/logs\/stream$/,
	/^\/api\/storage\/insights\/stream$/,
	/^\/api\/tasks\/stream$/
];

/**
 * The stream's path without the base path, or `null` for anything that is not
 * one of our live streams.
 */
export function toLiveStreamPath(url: string): string | null {
	if (!url.startsWith('/') || url.startsWith('//')) return null;
	const queryAt = url.indexOf('?');
	const pathname = stripBase(queryAt === -1 ? url : url.slice(0, queryAt));
	if (!LIVE_STREAMS.some((stream) => stream.test(pathname))) return null;
	return queryAt === -1 ? pathname : pathname + url.slice(queryAt);
}
