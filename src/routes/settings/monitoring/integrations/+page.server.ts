import type { PageServerLoad } from './$types';
import { listIntegrationHealth } from '#lib/server/diagnostics/integration-health.js';

export const load: PageServerLoad = async ({ depends }) => {
	depends('app:integration-health');
	return { integrations: await listIntegrationHealth() };
};
