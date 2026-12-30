import type { RequestHandler } from './$types.js';
import { basename } from 'node:path';
import { requireAuth } from '#lib/server/auth/authorization.js';
import { musicScanIssueService } from '#lib/server/music/MusicScanIssueService.js';
import { hiddenLibrariesFor } from '#lib/server/library/visibility.js';

/**
 * GET /api/music/scan-issues - folders the scanner could not identify.
 *
 * The endpoint is on the viewer allowlist (the library page shows a count), so
 * a non-admin response must not carry the scanner's absolute filesystem paths.
 * Admins get the full rows the admin page edits.
 */
export const GET: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	// The folders may lie in a library that is hidden from this account.
	const restricted = hiddenLibrariesFor(event.locals.user).size > 0;
	const issues = restricted ? [] : musicScanIssueService.listPending();
	const redacted = event.locals.user?.role === 'admin';
	return Response.json({
		success: true,
		issues: redacted
			? issues
			: issues.map((issue) => ({ ...issue, folder: basename(issue.folder) }))
	});
};
