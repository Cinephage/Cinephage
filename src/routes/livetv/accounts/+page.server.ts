import { redirect } from '@sveltejs/kit';
import { withBase } from '#lib/paths.js';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async () => {
	throw redirect(308, withBase('/settings/integrations/livetv?tab=accounts'));
};
