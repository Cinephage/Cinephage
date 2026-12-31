/**
 * Smart List API - Single resource endpoints
 * GET /api/smartlists/[id] - Get a smart list
 * PUT /api/smartlists/[id] - Update a smart list
 * DELETE /api/smartlists/[id] - Delete a smart list
 */

import type { RequestHandler } from './$types';
import { getSmartListService } from '#lib/server/smartlists/index.js';
import type { UpdateSmartListInput } from '#lib/server/smartlists/types.js';
import { db } from '#lib/server/db/index.js';
import { rootFolders } from '#lib/server/db/schema.js';
import { isAppError } from '#lib/errors/index.js';
import { z } from 'zod';
import { smartListCsvImportSchema } from '#lib/validation/schemas.js';
import { eq } from 'drizzle-orm';

const updateSchema = z.object({
	name: z.string().min(1).max(100).optional(),
	description: z.string().max(101).optional().nullable(),
	/** Admin only: set the list's owner, or null for shared. */
	userId: z.string().trim().min(1).nullable().optional(),
	filters: z
		.object({
			withGenres: z.array(z.number()).optional(),
			withoutGenres: z.array(z.number()).optional(),
			genreMode: z.enum(['and', 'or']).optional(),
			yearMin: z.number().optional(),
			yearMax: z.number().optional(),
			releaseDateMin: z.string().optional(),
			releaseDateMax: z.string().optional(),
			voteAverageMin: z.number().min(0).max(10).optional(),
			voteAverageMax: z.number().min(0).max(10).optional(),
			voteCountMin: z.number().optional(),
			popularityMin: z.number().optional(),
			popularityMax: z.number().optional(),
			withCast: z.array(z.number()).optional(),
			withCrew: z.array(z.number()).optional(),
			withKeywords: z.array(z.number()).optional(),
			withoutKeywords: z.array(z.number()).optional(),
			withWatchProviders: z.array(z.number()).optional(),
			watchRegion: z.string().optional(),
			certification: z.string().optional(),
			certificationCountry: z.string().optional(),
			runtimeMin: z.number().optional(),
			runtimeMax: z.number().optional(),
			withOriginalLanguage: z.string().optional(),
			withStatus: z.string().optional(),
			withReleaseType: z.array(z.number()).optional()
		})
		.optional(),
	sortBy: z
		.enum([
			'popularity.desc',
			'popularity.asc',
			'vote_average.desc',
			'vote_average.asc',
			'primary_release_date.desc',
			'primary_release_date.asc',
			'first_air_date.desc',
			'first_air_date.asc',
			'revenue.desc',
			'revenue.asc',
			'title.asc',
			'title.desc'
		])
		.optional(),
	itemLimit: z.number().min(1).max(1000).optional(),
	excludeInLibrary: z.boolean().optional(),
	showUpgradeableOnly: z.boolean().optional(),
	excludedTmdbIds: z.array(z.number()).optional(),
	scoringProfileId: z.string().optional().nullable(),
	autoAddBehavior: z.enum(['disabled', 'add_only', 'add_and_search']).optional(),
	rootFolderId: z.string().optional().nullable(),
	autoAddMonitored: z.boolean().optional(),
	autoAddLimit: z.number().int().min(1).max(500).optional(),
	minimumAvailability: z.string().optional(),
	wantsSubtitles: z.boolean().optional(),
	languageProfileId: z.string().optional().nullable(),
	refreshIntervalHours: z.number().min(1).max(168).optional(),
	enabled: z.boolean().optional(),
	listSourceType: z
		.enum([
			'tmdb-discover',
			'external-json',
			'trakt-list',
			'custom-manual',
			'playlist',
			'musicbrainz-new-releases',
			'user-listening'
		])
		.optional(),
	externalSourceConfig: z
		.object({
			url: z.string().optional(),
			headers: z.record(z.string(), z.unknown()).optional(),
			listId: z.string().optional(),
			username: z.string().optional(),
			trackLimit: z.number().int().min(1).max(200).optional(),
			releaseTypes: z.array(z.string()).optional(),
			lookbackDays: z.number().int().min(1).max(365).optional(),
			artistLimit: z.number().int().min(1).max(100).optional(),
			recentShare: z.number().int().min(0).max(100).optional(),
			songLimit: z.number().int().min(0).max(200).optional(),
			albumLimit: z.number().int().min(0).max(200).optional(),
			autoAddScope: z.enum(['track', 'album']).optional(),
			csvImport: smartListCsvImportSchema.optional()
		})
		.optional(),
	// null clears the preset (switching to a custom URL or another source); omitted keeps it.
	presetId: z.string().nullable().optional(),
	presetProvider: z.string().nullable().optional(),
	presetSettings: z.record(z.string(), z.unknown()).nullable().optional()
});

/** One smart list. */
export const GET: RequestHandler = async ({ params }) => {
	const service = getSmartListService();
	const list = await service.getSmartList(params.id);

	if (!list) {
		return Response.json({ error: 'Smart list not found' }, { status: 404 });
	}

	return Response.json(list);
};

/** Change a smart list. */
export const PUT: RequestHandler = async ({ params, request, locals }) => {
	try {
		const body = await request.json();
		const data = updateSchema.parse(body);
		const normalizedData = {
			...data,
			description:
				data.description === undefined
					? undefined
					: data.description === null
						? null
						: data.description.trim() || null,
			rootFolderId:
				data.rootFolderId === undefined
					? undefined
					: data.rootFolderId === null
						? null
						: data.rootFolderId.trim() || null
		};

		const service = getSmartListService();
		const existing = await service.getSmartList(params.id);
		if (!existing) {
			return Response.json({ error: 'Smart list not found' }, { status: 404 });
		}

		let effectiveData = normalizedData as UpdateSmartListInput;
		if (locals.user?.role !== 'admin') {
			const owner = locals.user;
			if (!owner || existing.userId !== owner.id) {
				return Response.json({ error: 'Smart list not found' }, { status: 404 });
			}
			// The owner tunes a list assigned to them: weights, counts, auto-add,
			// auto-refresh and quality profile. Media type, source, owner,
			// filters and presets stay admin-managed.
			let externalSourceConfig: UpdateSmartListInput['externalSourceConfig'];
			if (data.externalSourceConfig) {
				const merged: Record<string, unknown> = {
					...((existing.externalSourceConfig ?? {}) as Record<string, unknown>)
				};
				if (data.externalSourceConfig.recentShare !== undefined)
					merged.recentShare = data.externalSourceConfig.recentShare;
				if (data.externalSourceConfig.songLimit !== undefined)
					merged.songLimit = data.externalSourceConfig.songLimit;
				if (data.externalSourceConfig.albumLimit !== undefined)
					merged.albumLimit = data.externalSourceConfig.albumLimit;
				if (data.externalSourceConfig.autoAddScope !== undefined)
					merged.autoAddScope = data.externalSourceConfig.autoAddScope;
				externalSourceConfig = merged as UpdateSmartListInput['externalSourceConfig'];
			}
			effectiveData = {
				name: data.name,
				description: normalizedData.description,
				itemLimit: data.itemLimit,
				refreshIntervalHours: data.refreshIntervalHours,
				scoringProfileId: data.scoringProfileId,
				autoAddBehavior: data.autoAddBehavior,
				rootFolderId: normalizedData.rootFolderId,
				autoAddMonitored: data.autoAddMonitored,
				autoAddLimit: data.autoAddLimit,
				enabled: data.enabled,
				externalSourceConfig
			};
		}

		const effectiveSource = effectiveData.listSourceType ?? existing.listSourceType;
		const effectiveOwnerId =
			effectiveData.userId !== undefined ? effectiveData.userId : existing.userId;
		if (effectiveSource === 'user-listening' && !effectiveOwnerId) {
			return Response.json({ error: 'A listening list needs an owner' }, { status: 400 });
		}

		const effectiveAutoAddBehavior =
			effectiveData.autoAddBehavior ?? existing.autoAddBehavior ?? 'disabled';
		const effectiveRootFolderId =
			effectiveData.rootFolderId !== undefined
				? (effectiveData.rootFolderId ?? '').trim()
				: (existing.rootFolderId ?? '').trim();
		const effectiveMediaType =
			existing.mediaType === 'movie' ? 'movie' : existing.mediaType === 'music' ? 'music' : 'tv';

		if (effectiveAutoAddBehavior !== 'disabled' && !effectiveRootFolderId) {
			return Response.json(
				{ error: 'Root folder is required when Auto Search is enabled' },
				{ status: 400 }
			);
		}

		if (effectiveAutoAddBehavior !== 'disabled' && effectiveRootFolderId) {
			const [folder] = await db
				.select({
					id: rootFolders.id,
					mediaType: rootFolders.mediaType,
					readOnly: rootFolders.readOnly
				})
				.from(rootFolders)
				.where(eq(rootFolders.id, effectiveRootFolderId))
				.limit(1);

			if (!folder) {
				return Response.json({ error: 'Selected root folder was not found' }, { status: 400 });
			}

			if (folder.mediaType !== effectiveMediaType) {
				const label = (type: string) =>
					type === 'movie' ? 'movie' : type === 'music' ? 'music' : 'TV';
				const expected = label(effectiveMediaType);
				const actual = label(folder.mediaType);
				return Response.json(
					{
						error: `Selected root folder is a ${actual} folder. Choose a ${expected} folder.`
					},
					{ status: 400 }
				);
			}

			if (folder.readOnly) {
				return Response.json(
					{ error: 'Selected root folder is read-only. Choose a writable folder.' },
					{ status: 400 }
				);
			}
		}

		const list = await service.updateSmartList(params.id, effectiveData);

		if (!list) {
			return Response.json({ error: 'Smart list not found' }, { status: 404 });
		}

		return Response.json(list);
	} catch (error) {
		if (error instanceof z.ZodError) {
			return Response.json({ error: 'Validation failed', details: error.issues }, { status: 400 });
		}
		if (isAppError(error)) {
			return Response.json(error.toJSON(), { status: error.statusCode });
		}
		const message = error instanceof Error ? error.message : 'Unknown error';
		return Response.json({ error: message }, { status: 500 });
	}
};

/** Delete a smart list. */
export const DELETE: RequestHandler = async ({ params }) => {
	const service = getSmartListService();
	const deleted = await service.deleteSmartList(params.id);

	if (!deleted) {
		return Response.json({ error: 'Smart list not found' }, { status: 404 });
	}

	return Response.json({ success: true });
};
