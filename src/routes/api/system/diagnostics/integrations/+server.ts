import type { RequestHandler } from './$types.js';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { listIntegrationHealth } from '#lib/server/diagnostics/integration-health.js';

/**
 * List the health of every integration.
 *
 * Indexers, download clients, media servers, notification connections, Usenet
 * servers, subtitle providers and Live TV accounts, read from the state each
 * one already records. Nothing is probed. Admin-only.
 */
export const GET: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	const integrations = await listIntegrationHealth();
	return Response.json({ success: true, integrations });
};
