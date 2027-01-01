import type { RequestHandler } from './$types';
import { requireArrCompatEnabled } from '#lib/server/arr/requireArrCompatEnabled.js';

/**
 * GET /api/prowlarr/ping
 * Liveness check. Needs no key, as with Prowlarr.
 */
export const GET: RequestHandler = () =>
	requireArrCompatEnabled() ?? Response.json({ status: 'OK' });
