/**
 * User-facing request list + creation.
 *
 * GET  /api/requests - viewers see only their own (server-enforced);
 *                      admins see all. Query: filter, mediaType, take, skip,
 *                      sort (added|modified), requestedBy (admins only).
 *                      The answer carries total and hasMore for paging.
 *                      The filters downloading and partially_available are
 *                      derived at read time.
 *                      With the setting viewersSeeAllRequests on, a viewer
 *                      may ask for scope=all: every row, others' rows
 *                      reduced and marked own=false.
 * POST /api/requests - create a request (any non-banned account; further
 *                      gating lives in RequestService with machine codes).
 *
 * The viewer allowlist in hooks.server.ts admits both verbs for non-admins;
 * self-scoping is enforced HERE, never in the UI.
 */

import type { RequestHandler } from './$types.js';
import { db } from '#lib/server/db/index.js';
import { scoringProfiles, user } from '#lib/server/db/schema.js';
import { inArray } from 'drizzle-orm';
import { parseBody } from '#lib/server/api/validate.js';
import { getRequestService, type RequestListFilter } from '#lib/server/requests/RequestService.js';
import {
	createRequestSchema,
	toRequestDto,
	toSharedRequestDto,
	toRequestErrorResponse,
	requesterFromLocals
} from '#lib/server/requests/http.js';
import { getRequestSettingsService } from '#lib/server/requests/RequestSettingsService.js';
import { loadRequestProgress } from '#lib/server/requests/request-progress.js';
import type { RequestDerivedStatus, RequestStatus } from '#lib/server/requests/types.js';

const FILTER_TO_STATUSES: Record<string, RequestStatus[]> = {
	all: [],
	pending: ['pending'],
	approved: ['approved', 'awaiting_target'],
	fulfilled: ['fulfilled'],
	processing: ['approved'],
	failed: ['failed'],
	declined: ['declined', 'expired'],
	cancelled: ['cancelled'],
	downloading: ['approved'],
	partially_available: ['approved']
};

const DERIVED_FILTERS: readonly string[] = [
	'downloading',
	'partially_available'
] satisfies RequestDerivedStatus[];

/** The requests, filtered and sorted. */
export const GET: RequestHandler = async (event) => {
	const requester = requesterFromLocals(event.locals);
	if (!requester) {
		return Response.json({ success: false, error: 'Unauthorized' }, { status: 401 });
	}

	const filter = event.url.searchParams.get('filter') ?? 'all';
	const mediaTypeParam = event.url.searchParams.get('mediaType');
	const sortParam = event.url.searchParams.get('sort');
	const take = Number(event.url.searchParams.get('take') ?? 50);
	const skip = Number(event.url.searchParams.get('skip') ?? 0);

	const statuses = FILTER_TO_STATUSES[filter] ?? [];
	const derived = DERIVED_FILTERS.includes(filter);
	const offset = Number.isFinite(skip) ? Math.floor(Math.max(skip, 0)) : 0;
	const limit = Number.isFinite(take) ? Math.floor(Math.min(Math.max(take, 1), 100)) : 50;
	const isAdmin = requester.role === 'admin';
	const shared =
		!isAdmin &&
		event.url.searchParams.get('scope') === 'all' &&
		(await getRequestSettingsService().getRequestSettings()).viewersSeeAllRequests;
	const where: RequestListFilter = {
		// Viewers are scoped to their own rows unless sharing is on and they
		// ask for all; admins see everything and may narrow it to one person.
		requesterId: isAdmin
			? event.url.searchParams.get('requestedBy') || undefined
			: shared
				? undefined
				: requester.id,
		viewer: requester,
		statuses: statuses.length > 0 ? statuses : undefined,
		mediaType:
			mediaTypeParam === 'movie' || mediaTypeParam === 'series' || mediaTypeParam === 'music'
				? mediaTypeParam
				: undefined
	};
	const matches = await getRequestService().listRequests({
		...where,
		take: limit,
		skip: offset,
		sort: sortParam === 'modified' ? 'modified' : 'added',
		unpaged: derived
	});
	const progress = await loadRequestProgress(matches);
	// A derived state is not a column, so its filter, paging and total apply here.
	const filtered = derived
		? matches.filter((r) => progress.get(r.id)?.derivedStatus === filter)
		: matches;
	const results = derived ? filtered.slice(offset, offset + limit) : matches;
	const total = derived ? filtered.length : await getRequestService().countRequests(where);

	// Decorate with display names so the admin queue can attribute rows.
	const userIds = [
		...new Set(results.flatMap((r) => [r.requestedBy, r.decidedBy].filter((v): v is string => !!v)))
	];
	const usersById = new Map<string, string>();
	if (userIds.length > 0) {
		const rows = await db
			.select({ id: user.id, displayUsername: user.displayUsername, name: user.name })
			.from(user)
			.where(inArray(user.id, userIds));
		for (const row of rows) {
			usersById.set(row.id, row.displayUsername || row.name || row.id);
		}
	}

	// Name the picked quality profile so approvers see it before deciding.
	const profileIds = [
		...new Set(results.map((r) => r.scoringProfileId).filter((v): v is string => !!v))
	];
	const profilesById = new Map<string, string>();
	if (profileIds.length > 0) {
		const rows = await db
			.select({ id: scoringProfiles.id, name: scoringProfiles.name })
			.from(scoringProfiles)
			.where(inArray(scoringProfiles.id, profileIds));
		for (const row of rows) {
			profilesById.set(row.id, row.name);
		}
	}

	return Response.json({
		success: true,
		requests: results.map((r) => {
			if (!shared) return toRequestDto(r, usersById, profilesById, progress);
			return r.requestedBy === requester.id
				? { ...toRequestDto(r, usersById, profilesById, progress), own: true }
				: { ...toSharedRequestDto(r, usersById, progress), own: false };
		}),
		total,
		hasMore: offset + results.length < total
	});
};

/** Ask for a movie or a series. */
export const POST: RequestHandler = async (event) => {
	const requester = requesterFromLocals(event.locals);
	if (!requester) {
		return Response.json({ success: false, error: 'Unauthorized' }, { status: 401 });
	}

	try {
		const body = await parseBody(event.request, createRequestSchema);
		const created = await getRequestService().create(requester, body);
		return Response.json(
			{ success: true, request: toRequestDto(created, new Map()) },
			{ status: 201 }
		);
	} catch (error) {
		return toRequestErrorResponse(error);
	}
};
