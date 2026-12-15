/**
 * GET /api/queue/stats
 *
 * Queue counters only, without the item list: cheap enough for the app shell
 * to poll for its Activity badge and tab-title counter.
 */

import type { RequestHandler } from './$types';
import { downloadMonitor } from '#lib/server/downloadClients/monitoring/index.js';

export const GET: RequestHandler = async () => {
	const stats = await downloadMonitor.getStats();
	return Response.json({ success: true, data: { stats } });
};
