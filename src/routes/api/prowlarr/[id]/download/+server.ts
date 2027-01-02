/**
 * GET /api/prowlarr/[id]/download?link=...&file=...
 * The torrent or NZB file behind the link of a search result.
 */
export { GET } from '../../api/v1/indexer/[id]/download/+server.js';
