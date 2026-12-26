import { z } from 'zod';
import type { RequestHandler } from './$types';
import { requireAuth } from '#lib/server/auth/authorization.js';
import { parseBody } from '#lib/server/api/validate.js';
import { mediaReportService } from '#lib/server/problem-reports/MediaReportService.js';
import { MEDIA_REPORT_KINDS } from '#lib/shared/media-reports.js';
import { NotFoundError } from '#lib/errors/index.js';
import { hiddenLibrariesFor, isHidden } from '#lib/server/library/visibility.js';

const createSchema = z.object({
	mediaType: z.enum(['movie', 'series', 'album']),
	mediaId: z.string().min(1).max(100),
	seasonNumber: z.number().int().min(0).max(10_000).nullish(),
	episodeNumber: z.number().int().min(0).max(100_000).nullish(),
	kind: z.enum(MEDIA_REPORT_KINDS),
	message: z.string().max(1000).nullish()
});

/** GET /api/problem-reports?closed=true - an admin gets everybody's, a user their own. */
export const GET: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	const { id, role } = event.locals.user!;
	const userId = role === 'admin' ? undefined : id;
	return Response.json({
		reports: mediaReportService.list({
			userId,
			open: event.url.searchParams.get('closed') !== 'true'
		}),
		openCount: mediaReportService.countOpen(userId)
	});
};

/** POST /api/problem-reports - say what is wrong with a title. */
export const POST: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	const body = await parseBody(event.request, createSchema);
	if (isHidden(body.mediaType, body.mediaId, hiddenLibrariesFor(event.locals.user))) {
		throw new NotFoundError('Title', body.mediaId);
	}
	const report = await mediaReportService.create(body, event.locals.user!.id);
	return Response.json({ report }, { status: 201 });
};
