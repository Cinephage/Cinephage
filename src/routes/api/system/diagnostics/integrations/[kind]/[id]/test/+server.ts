import type { RequestHandler } from './$types.js';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { isIntegrationKind, testIntegration } from '#lib/server/diagnostics/integration-health.js';

/**
 * Test one integration's connection.
 *
 * Runs the same test as the integration's own settings page, records the
 * outcome the same way, and times it. A failed test is a 200 with
 * `{ success: false, error }`: the request worked, the integration did not.
 * Admin-only.
 */
export const POST: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	const { kind, id } = event.params;
	if (!isIntegrationKind(kind)) {
		return Response.json(
			{ success: false, error: `Unknown integration kind: ${kind}` },
			{ status: 400 }
		);
	}

	const result = await testIntegration(kind, id);
	if (!result) {
		return Response.json({ success: false, error: 'Integration not found' }, { status: 404 });
	}
	return Response.json(result);
};
