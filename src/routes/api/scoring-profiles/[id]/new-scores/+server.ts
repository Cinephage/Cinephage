import type { RequestHandler } from './$types';
import { eq } from 'drizzle-orm';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { parseBody } from '#lib/server/api/validate.js';
import { db } from '#lib/server/db/index.js';
import { scoringProfiles } from '#lib/server/db/schema.js';
import { newDefaultScores } from '#lib/server/quality/built-in-scores.js';
import { qualityFilter } from '#lib/server/quality/index.js';
import { getProfile } from '#lib/server/scoring/index.js';
import { newFormatScoresSchema } from '#lib/validation/schemas.js';

/** Accept or decline the format scores an app update offers for a built-in profile. */
export const POST: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	const { formatIds, accept } = await parseBody(event.request, newFormatScoresSchema);
	const { id } = event.params;
	const row = db.select().from(scoringProfiles).where(eq(scoringProfiles.id, id)).get();
	const defaults = getProfile(id)?.formatScores;
	if (!row?.isBuiltIn || !defaults) {
		return Response.json({ error: 'Built-in profile not found' }, { status: 404 });
	}

	// Only what the admin saw and what is still open.
	const stored = row.formatScores ?? {};
	const offered = newDefaultScores(defaults, stored);
	const answered = formatIds.filter((formatId) => formatId in offered);
	db.update(scoringProfiles)
		.set({
			formatScores: {
				...stored,
				...Object.fromEntries(answered.map((key) => [key, accept ? offered[key] : 0]))
			},
			...(accept && {
				acceptedFormatIds: [...new Set([...(row.acceptedFormatIds ?? []), ...answered])]
			}),
			updatedAt: new Date().toISOString()
		})
		.where(eq(scoringProfiles.id, id))
		.run();
	qualityFilter.clearProfileCache(id);

	return Response.json({ success: true, updated: answered.length });
};
