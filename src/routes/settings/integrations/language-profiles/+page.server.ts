import { redirect } from '@sveltejs/kit';

import { withBase } from '#lib/paths.js';
// Language profiles management moved to the Library > Languages tab.
export const load = () => {
	throw redirect(308, withBase('/settings/library/languages'));
};
