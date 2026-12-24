/**
 * HLS playlist of a channel, at an address that ends in .m3u8
 *
 * Some players go by the address: they never start a playlist whose path has no
 * .m3u8 ending, whatever its content type says.
 */

import type { RequestHandler } from './$types';
import {
	handleStreamGet,
	handleStreamHead,
	handleStreamOptions
} from '#lib/server/livetv/streaming/StreamRequestHandler.js';

function asPlaylist(url: URL): URL {
	const playlistUrl = new URL(url);
	playlistUrl.searchParams.set('format', 'hls');
	return playlistUrl;
}

/** HLS playlist of a channel, at an address that ends in .m3u8 */
export const GET: RequestHandler = async ({ params, request, url }) =>
	handleStreamGet(params.lineupId, request, asPlaylist(url));

/** Whether the channel answers, without its playlist */
export const HEAD: RequestHandler = async ({ params, request, url }) =>
	handleStreamHead(params.lineupId, asPlaylist(url), request.signal);

/** Cross-origin preflight for the playlist */
export const OPTIONS: RequestHandler = async () => handleStreamOptions();
