import { redirect } from '@sveltejs/kit';

import { withBase } from '#lib/paths.js';
export const load = () => {
	throw redirect(307, withBase('/settings/integrations/indexers'));
};
