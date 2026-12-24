import { z } from 'zod';
import type { RequestHandler } from './$types';
import { requireAdmin, requireAuth } from '#lib/server/auth/authorization.js';
import { parseBody } from '#lib/server/api/validate.js';
import { mediaReportService } from '#lib/server/problem-reports/MediaReportService.js';

const closeSchema = z.object({
	status: z.enum(['resolved', 'dismissed']),
	answer: z.string().max(1000).nullish()
});

/** PATCH /api/problem-reports/[id] - an admin closes it, with an answer for its author. */
export const PATCH: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	const { status, answer } = await parseBody(event.request, closeSchema);
	return Response.json({
		report: await mediaReportService.close(event.params.id, status, answer, event.locals.user!.id)
	});
};

/** DELETE /api/problem-reports/[id] - withdraw one's own, or any for an admin. */
export const DELETE: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	const { id, role } = event.locals.user!;
	mediaReportService.remove(event.params.id, id, role === 'admin');
	return Response.json({ success: true });
};
