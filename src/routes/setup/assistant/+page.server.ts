import type { PageServerLoad } from './$types';
import { requireAdminPage } from '#lib/server/auth/authorization.js';
import { hasInstallCountAnswer } from '#lib/server/install-count/InstallCountService.js';
import { getSetupOverview } from '#lib/server/setup/setup-overview.js';

export const load: PageServerLoad = async ({ locals }) => {
	requireAdminPage(locals);
	const [overview, telemetryAnswered] = await Promise.all([
		getSetupOverview(),
		hasInstallCountAnswer()
	]);
	return { overview, telemetryAnswered };
};
