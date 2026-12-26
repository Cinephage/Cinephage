import type { PageServerLoad } from './$types';
import { requireAdminPage } from '#lib/server/auth/authorization.js';
import { getInstallCountStatus } from '#lib/server/install-count/InstallCountService.js';
import { getSetupOverview } from '#lib/server/setup/setup-overview.js';

export const load: PageServerLoad = async ({ locals }) => {
	requireAdminPage(locals);
	const [overview, installCount] = await Promise.all([getSetupOverview(), getInstallCountStatus()]);
	return {
		overview,
		installCountQuestion: installCount.enabled === null ? installCount.payload : null
	};
};
