/**
 * GET /api/live?stream=/api/a/stream&stream=/api/b/stream
 *
 * All live streams of a tab over one connection (see src/lib/sse/live-source.ts).
 * Each stream is asked for with the caller's own session through the normal
 * request guards, so this route grants nothing that the stream itself refuses.
 */

import type { RequestHandler } from './$types';
import { withBase } from '#lib/paths.js';
import { MAX_LIVE_STREAMS, toLiveStreamPath } from '#lib/sse/live-paths.js';
import { joinEventStreams } from '#lib/server/live-streams.js';

export const GET: RequestHandler = async ({ url, fetch }) => {
	const paths = url.searchParams.getAll('stream').map(toLiveStreamPath);
	if (paths.length === 0 || paths.length > MAX_LIVE_STREAMS || paths.includes(null)) {
		return Response.json(
			{ success: false, error: 'Unknown live stream', code: 'VALIDATION_ERROR' },
			{ status: 400 }
		);
	}

	const responses = await Promise.all(
		paths.map((path) =>
			fetch(withBase(path!), { headers: { accept: 'text/event-stream' } }).catch(
				() => new Response(null, { status: 500 })
			)
		)
	);
	if (responses.every((response) => !response.ok)) return responses[0];

	return new Response(joinEventStreams(responses), {
		headers: {
			'Content-Type': 'text/event-stream',
			'Cache-Control': 'no-cache',
			Connection: 'keep-alive',
			'X-Accel-Buffering': 'no'
		}
	});
};
