/**
 * Smart List Items API
 * GET /api/smartlists/[id]/items - Get items in a smart list
 * POST /api/smartlists/[id]/items - Bulk actions on items
 */

import type { RequestHandler } from './$types';
import { getSmartListService } from '#lib/server/smartlists/index.js';
import { z } from 'zod';
import { smartListItemsActionSchema } from '#lib/validation/schemas.js';
import { getBlockedTmdbIdSet } from '#lib/server/library/status.js';

/** The titles of a smart list, one page at a time. */
export const GET: RequestHandler = async ({ params, url, locals }) => {
	const service = getSmartListService();

	const list = await service.getSmartList(params.id);
	if (!list) {
		return Response.json({ error: 'Smart list not found' }, { status: 404 });
	}
	if (locals.user?.role !== 'admin' && list.userId !== locals.user?.id) {
		return Response.json({ error: 'Smart list not found' }, { status: 404 });
	}

	const page = Math.max(parseInt(url.searchParams.get('page') ?? '1', 10) || 1, 1);
	// Clamp: this was the only paginated endpoint with no ceiling at all.
	const limit = Math.min(
		Math.max(parseInt(url.searchParams.get('limit') ?? '50', 10) || 50, 1),
		500
	);
	const inLibraryParam = url.searchParams.get('inLibrary');
	const includeExcluded = url.searchParams.get('includeExcluded') === 'true';
	const query = url.searchParams.get('q') ?? undefined;

	let inLibrary: boolean | null = null;
	if (inLibraryParam === 'true') inLibrary = true;
	else if (inLibraryParam === 'false') inLibrary = false;

	const items = await service.getSmartListItems(params.id, {
		page,
		limit,
		inLibrary,
		includeExcluded,
		query,
		// A removed playlist entry is kept for provenance but is not the list.
		activeOnly: list.mediaType === 'music'
	});

	const blockedIds = await getBlockedTmdbIdSet('all');
	const filtered =
		blockedIds.size > 0
			? items.items.filter((item) => item.tmdbId == null || !blockedIds.has(item.tmdbId))
			: items.items;

	return Response.json({
		items: {
			...items,
			items: filtered
		},
		page,
		limit,
		total: list.cachedItemCount ?? 0,
		query: query ?? null
	});
};

/** Exclude titles from a smart list, include them again or add them to the library. */
export const POST: RequestHandler = async ({ params, request, locals }) => {
	try {
		const body = await request.json();
		const data = smartListItemsActionSchema.parse(body);

		const service = getSmartListService();

		const list = await service.getSmartList(params.id);
		if (!list) {
			return Response.json({ error: 'Smart list not found' }, { status: 404 });
		}
		if (locals.user?.role !== 'admin' && list.userId !== locals.user?.id) {
			return Response.json({ error: 'Smart list not found' }, { status: 404 });
		}

		if (data.action === 'exclude' && data.itemIds && data.itemIds.length > 0) {
			for (const itemId of data.itemIds) {
				await service.excludeItemById(params.id, itemId);
			}
			return Response.json({ success: true, excluded: data.itemIds.length });
		}

		if (data.action === 'include' && data.itemIds && data.itemIds.length > 0) {
			for (const itemId of data.itemIds) {
				await service.includeItemById(params.id, itemId);
			}
			return Response.json({ success: true, included: data.itemIds.length });
		}

		if (data.action === 'exclude' && data.tmdbIds) {
			for (const tmdbId of data.tmdbIds) {
				await service.excludeItem(params.id, tmdbId);
			}
			return Response.json({ success: true, excluded: data.tmdbIds.length });
		}

		if (data.action === 'include' && data.tmdbIds) {
			for (const tmdbId of data.tmdbIds) {
				await service.includeItem(params.id, tmdbId);
			}
			return Response.json({ success: true, included: data.tmdbIds.length });
		}

		if (data.action === 'addToLibrary' && data.itemIds && data.itemIds.length > 0 && data.scope) {
			if (list.mediaType !== 'music') {
				return Response.json({ error: 'Scoped adds are music only' }, { status: 400 });
			}
			const totals = {
				success: true,
				added: 0,
				alreadyInLibrary: 0,
				failed: 0,
				albumsFound: 0,
				errors: [] as Array<{ title?: string; mbid?: string; error: string }>
			};
			for (const itemId of data.itemIds) {
				const result = await service.addMusicItemScoped(params.id, itemId, data.scope);
				totals.added += result.added;
				totals.alreadyInLibrary += result.alreadyInLibrary;
				totals.failed += result.failed;
				totals.albumsFound += result.albumsFound;
				totals.errors.push(...result.errors);
			}
			totals.success = totals.failed === 0;
			return Response.json(totals);
		}

		if (data.action === 'addToLibrary' && data.itemIds && data.itemIds.length > 0) {
			const result = await service.bulkAddToLibrary(params.id, data.itemIds);
			return Response.json(result);
		}

		if (data.action === 'addToLibrary' && data.tmdbIds && data.tmdbIds.length > 0) {
			const result = await service.bulkAddToLibraryByTmdbIds(params.id, data.tmdbIds);
			return Response.json(result);
		}

		return Response.json({ error: 'Invalid action or missing parameters' }, { status: 400 });
	} catch (error) {
		if (error instanceof z.ZodError) {
			return Response.json({ error: 'Validation failed', details: error.issues }, { status: 400 });
		}
		const message = error instanceof Error ? error.message : 'Unknown error';
		return Response.json({ error: message }, { status: 500 });
	}
};
