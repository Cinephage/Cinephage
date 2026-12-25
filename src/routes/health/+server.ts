import { redirect } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { withBase } from '#lib/paths.js';
export const GET: RequestHandler = async ({ url }) => {
	const search = url.search || '';
	throw redirect(308, withBase(`/api/health${search}`));
};
