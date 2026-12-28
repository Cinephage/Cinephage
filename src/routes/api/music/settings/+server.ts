import { z } from 'zod';
import type { RequestHandler } from './$types.js';
import { requireAdmin, requireAuth } from '#lib/server/auth/authorization.js';
import { parseBody } from '#lib/server/api/validate.js';
import { musicProfileService } from '#lib/server/music/MusicProfileService.js';
import { getLibraryEntityService } from '#lib/server/library/LibraryEntityService.js';
import {
	refusesOtherArtistImports,
	setRefusesOtherArtistImports
} from '#lib/server/music/tagged-other-artist.js';

const patchSchema = z
	.object({
		defaultProfileId: z.string().min(1).optional(),
		refuseOtherArtistImports: z.boolean().optional()
	})
	.refine(
		(body) => body.defaultProfileId !== undefined || body.refuseOtherArtistImports !== undefined,
		{ message: 'defaultProfileId or refuseOtherArtistImports is required' }
	);

/**
 * GET /api/music/settings - which music profile unassigned items inherit, and
 * whether downloads tagged as another artist are refused.
 */
export const GET: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	// The instance default is not always what an item gets: the default music
	// library sits above it. Report both so an add dialog can show the truth.
	const libraries = await getLibraryEntityService().listLibraries({ mediaType: 'music' });
	const library = libraries.find((entry) => entry.isDefault) ?? libraries[0] ?? null;
	const effective = musicProfileService.resolve(null, null, library?.qualityProfileId);

	return Response.json({
		success: true,
		defaultProfileId: musicProfileService.getDefaultId(),
		effectiveProfile: { id: effective.id, name: effective.name },
		refuseOtherArtistImports: refusesOtherArtistImports()
	});
};

/**
 * PATCH /api/music/settings - set the default music profile, and/or whether the
 * import of a finished download is refused when its files are tagged as another
 * artist and name other songs.
 */
export const PATCH: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	let input: z.infer<typeof patchSchema>;
	try {
		input = await parseBody(event.request, patchSchema);
	} catch (err) {
		return Response.json(
			{ error: 'Invalid request', details: err instanceof Error ? err.message : String(err) },
			{ status: 400 }
		);
	}
	const { defaultProfileId, refuseOtherArtistImports } = input;
	if (defaultProfileId !== undefined && !musicProfileService.setDefault(defaultProfileId)) {
		return Response.json({ error: 'Profile not found' }, { status: 404 });
	}
	if (refuseOtherArtistImports !== undefined) {
		setRefusesOtherArtistImports(refuseOtherArtistImports);
	}

	return Response.json({ success: true, defaultProfileId, refuseOtherArtistImports });
};
