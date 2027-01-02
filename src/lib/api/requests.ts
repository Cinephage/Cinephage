import type { ApprovalSettings } from '#lib/server/requests/approval.js';
import type { RequestService } from '#lib/server/requests/RequestService.js';
import { apiGet, apiPost, apiPut, apiDelete } from './client.js';
import type { DesiredQuality } from '#lib/types/library.js';

// ---------------------------------------------------------------------------
// Response payload types (client mirrors of the JSON the server emits)
// ---------------------------------------------------------------------------

export type RequestStatus =
	| 'pending'
	| 'approved'
	| 'awaiting_target'
	| 'failed'
	| 'declined'
	| 'expired'
	| 'cancelled'
	| 'fulfilled';

export type RequestDerivedStatus = 'downloading' | 'partially_available';

export type RequestMediaType = 'movie' | 'series' | 'music';

export interface RequestEpisodeEntry {
	seasonNumber: number;
	episodeNumber: number;
}

export interface MediaRequest {
	id: string;
	mediaType: RequestMediaType;
	/** Null for a music request, which carries `mbid` instead. */
	tmdbId: number | null;
	mbid: string | null;
	deezerAlbumId?: string | null;
	albumId: string | null;
	title: string;
	posterPath: string | null;
	coverUrl: string | null;
	year: number | null;
	movieId: string | null;
	seriesId: string | null;
	status: RequestStatus;
	/** What is happening to an approved request right now (list endpoint only). */
	derivedStatus?: RequestDerivedStatus | null;
	/** Coarse percent while downloading (list endpoint only). */
	downloadProgress?: number | null;
	seasons: number[] | null;
	episodes: RequestEpisodeEntry[] | null;
	/** Quality profile the requester picked; null = library/default profile. */
	scoringProfileId: string | null;
	/** Resolution the requester picked; null = whatever the profile allows. */
	desiredResolution: DesiredQuality | null;
	/** Ceiling the requester had when asking; null = none. */
	maxResolution?: DesiredQuality | null;
	/** Asked for an instant stream placeholder while the download runs. */
	streamNow?: boolean;
	/** Name of that profile (list endpoint only); null when unset or deleted. */
	scoringProfileName?: string | null;
	/** Null on somebody else's request as a non-admin reads it. */
	requestedBy: string | null;
	/** Only in the shared view (scope=all): whether this is the caller's row. */
	own?: boolean;
	decidedBy: string | null;
	autoApproved: boolean;
	declineReason: string | null;
	failureReason: string | null;
	expiresAt: string | null;
	decidedAt: string | null;
	fulfilledAt: string | null;
	createdAt: string;
	updatedAt: string;
}

export interface QuotaStatus {
	days: number | null;
	limit: number | null;
	used: number;
	remaining: number | null;
	restricted: boolean;
}

export interface RequestCounts {
	total: number;
	pending: number;
	approved: number;
	awaiting_target: number;
	failed: number;
	declined: number;
	expired: number;
	cancelled: number;
	fulfilled: number;
}

export interface RequestCountResponse {
	counts: RequestCounts;
	quota: { movie: QuotaStatus; tv: QuotaStatus; music: QuotaStatus };
	autoApprove?: { movie: boolean; series: boolean; music: boolean };
	tvQuotaUnit?: 'episodes' | 'seasons';
	/** Quality profiles the caller may pick for a movie/series request. */
	selectableProfiles?: SelectableScoringProfile[];
	/** Resolutions the caller may limit a movie/series request to. */
	selectableResolutions?: DesiredQuality[];
	/** Nothing above it is downloaded for the caller; null = no ceiling. */
	maxResolution?: DesiredQuality | null;
	/** True when a stream placeholder can be written (streaming configured). */
	streamAvailable?: boolean;
}

export interface SelectableScoringProfile {
	id: string;
	name: string;
	description: string | null;
	minResolution: string | null;
	maxResolution: string | null;
	isDefault: boolean;
}

export type CreateRequestInput =
	| {
			mediaType: 'movie' | 'series';
			tmdbId: number;
			seasons?: number[];
			episodes?: RequestEpisodeEntry[];
			scoringProfileId?: string;
			desiredResolution?: DesiredQuality;
			/** Write a temporary .strm on approval so the title plays while it downloads. */
			streamNow?: boolean;
	  }
	| { mediaType: 'music'; mbid?: string; deezerAlbumId?: string };

export interface RequestNotification {
	id: string;
	userId: string;
	requestId: string | null;
	event: string;
	payload: Record<string, unknown>;
	readAt: string | null;
	createdAt: string;
}

// ---------------------------------------------------------------------------
// API calls
// ---------------------------------------------------------------------------

export interface ListRequestsOptions {
	filter?: string;
	mediaType?: RequestMediaType;
	take?: number;
	skip?: number;
	sort?: 'added' | 'modified';
	/** One requester's rows; admins only. */
	requestedBy?: string;
	/** Everybody's rows, for non-admins when the instance shares requests. */
	scope?: 'all';
}

export interface RequestPage {
	requests: MediaRequest[];
	/** Rows matching the filters, across all pages. */
	total: number;
	hasMore: boolean;
}

export async function listRequests(options: ListRequestsOptions = {}): Promise<MediaRequest[]> {
	return (await listRequestPage(options)).requests;
}

export async function listRequestPage(options: ListRequestsOptions = {}): Promise<RequestPage> {
	const params = new URLSearchParams();
	if (options.filter && options.filter !== 'all') params.set('filter', options.filter);
	if (options.mediaType) params.set('mediaType', options.mediaType);
	if (options.take !== undefined) params.set('take', String(options.take));
	if (options.skip !== undefined) params.set('skip', String(options.skip));
	if (options.sort) params.set('sort', options.sort);
	if (options.requestedBy) params.set('requestedBy', options.requestedBy);
	if (options.scope) params.set('scope', options.scope);
	const qs = params.toString();
	const response = await apiGet<Partial<RequestPage>>(`/api/requests${qs ? `?${qs}` : ''}`);
	return {
		requests: response.requests ?? [],
		total: response.total ?? 0,
		hasMore: response.hasMore ?? false
	};
}

export async function listRequesters(): Promise<Array<{ id: string; name: string }>> {
	const response = await apiGet<{ requesters: Array<{ id: string; name: string }> }>(
		'/api/requests/requesters'
	);
	return response.requesters ?? [];
}

export async function getRequestCounts(): Promise<RequestCountResponse> {
	return apiGet<RequestCountResponse>('/api/requests/count');
}

export interface RequestMediaStatus {
	mediaType: 'movie' | 'series';
	tmdbId: number;
	/** Series: scopes held by active requests for this title (any requester). */
	activeScopes?: Array<{ seasons: number[]; episodes: RequestEpisodeEntry[] }>;
	/** Movie: whether any active request exists. */
	active?: boolean;
	inLibrary: boolean;
	hasFile: boolean;
	monitored: boolean;
	/** "SxEy" keys of episodes that already have files. */
	availableEpisodes: string[];
	/** Series: "SxEy" keys of missing episodes that are already monitored. */
	monitoredEpisodes?: string[];
	/** Series: seasons with a file for every episode. */
	completeSeasons?: number[];
	/** Series: seasons whose missing episodes are all monitored already. */
	monitoredSeasons?: number[];
}

export async function getRequestMediaStatus(
	mediaType: 'movie' | 'series',
	tmdbId: number
): Promise<RequestMediaStatus> {
	return apiGet<RequestMediaStatus>(
		`/api/requests/media-status?mediaType=${mediaType}&tmdbId=${tmdbId}`
	);
}

export async function createRequest(input: CreateRequestInput): Promise<MediaRequest> {
	// Failures throw ApiError carrying the machine `code` (cooldown, quotas,
	// duplicates...) so callers can explain exactly why a request was refused.
	const response = await apiPost<{ request: MediaRequest }>('/api/requests', input);
	return response.request;
}

export async function cancelRequest(id: string): Promise<MediaRequest> {
	const response = await apiDelete<{ request: MediaRequest }>(`/api/requests/${id}`);
	return response.request;
}

/**
 * DELETE verb: cancels a pending request, removes a decided one outright.
 * The response shape says which happened.
 */
export async function deleteRequest(
	id: string
): Promise<{ cancelled: boolean; request?: MediaRequest }> {
	const response = await apiDelete<{
		request?: MediaRequest;
		deleted?: boolean;
	}>(`/api/requests/${id}`);
	return { cancelled: !response.deleted, request: response.request };
}

export type ApprovalReview = Awaited<ReturnType<RequestService['reviewApproval']>>;

export async function reviewApproval(id: string) {
	const response = await apiGet<{ review: ApprovalReview }>(`/api/requests/${id}/approve`);
	return response.review;
}

export async function approveRequest(
	id: string,
	settings?: ApprovalSettings
): Promise<MediaRequest> {
	const response = await apiPost<{ request: MediaRequest }>(`/api/requests/${id}/approve`, {
		settings
	});
	return response.request;
}

export async function declineRequest(id: string, reason: string): Promise<MediaRequest> {
	const response = await apiPost<{ request: MediaRequest }>(`/api/requests/${id}/decline`, {
		reason
	});
	return response.request;
}

export async function retryRequest(id: string): Promise<MediaRequest> {
	const response = await apiPost<{ request: MediaRequest }>(`/api/requests/${id}/retry`, {});
	return response.request;
}

export async function fulfillRequest(id: string): Promise<MediaRequest> {
	const response = await apiPost<{ request: MediaRequest }>(`/api/requests/${id}/fulfill`, {});
	return response.request;
}

export interface BulkOutcome {
	id: string;
	ok: boolean;
	status?: string;
	error?: string;
}

export async function bulkRequestAction(
	ids: string[],
	action: 'approve' | 'decline',
	reason?: string
): Promise<BulkOutcome[]> {
	const response = await apiPost<{ results: BulkOutcome[] }>('/api/requests/bulk', {
		ids,
		action,
		...(action === 'decline' && reason ? { reason } : {})
	});
	return response.results ?? [];
}

// ---------------------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------------------

export async function listNotifications(
	options: { unread?: boolean; take?: number } = {}
): Promise<{
	notifications: RequestNotification[];
	unreadCount: number;
}> {
	const params = new URLSearchParams();
	if (options.unread) params.set('unread', 'true');
	if (options.take !== undefined) params.set('take', String(options.take));
	const qs = params.toString();
	return apiGet<{ notifications: RequestNotification[]; unreadCount: number }>(
		`/api/user/notifications${qs ? `?${qs}` : ''}`
	);
}

export async function markNotificationsRead(ids?: string[]): Promise<void> {
	await apiPost('/api/user/notifications/read', ids ? { ids } : {});
}

export async function clearNotifications(): Promise<void> {
	await apiDelete('/api/user/notifications');
}

// ---------------------------------------------------------------------------
// Admin settings
// ---------------------------------------------------------------------------

export interface RequestSettings {
	requestsEnabled: boolean;
	autoApprove: { movie: boolean; series: boolean; music: boolean };
	defaultQuotas: {
		movie: { limit: number | null; days: number | null };
		tv: { limit: number | null; days: number | null };
		music: { limit: number | null; days: number | null };
	};
	tvQuotaUnit: 'episodes' | 'seasons';
	pendingTtlDays: number;
	reRequestCooldownDays: number;
	/** Non-admins may read everybody's requests. */
	viewersSeeAllRequests: boolean;
	/** Quality profiles non-admins may pick; empty = no choice offered. */
	selectableScoringProfileIds: string[];
	/** Resolutions non-admins may pick; empty = no choice offered. */
	selectableResolutions: DesiredQuality[];
	/** Nothing above it is downloaded for non-admins; null = no ceiling. */
	maxResolution: DesiredQuality | null;
}

export async function getRequestSettings(): Promise<{ settings: RequestSettings }> {
	const response = await apiGet<{ settings: RequestSettings }>('/api/settings/request-settings');
	return { settings: response.settings };
}

export async function saveRequestSettings(
	settings: RequestSettings
): Promise<{ settings: RequestSettings }> {
	const response = await apiPut<{ settings: RequestSettings }>(
		'/api/settings/request-settings',
		settings
	);
	return { settings: response.settings };
}

export interface UserRequestSettings {
	userId: string;
	requestsDisabled: boolean;
	autoApprove: boolean | null;
	movieQuotaLimit: number | null;
	movieQuotaDays: number | null;
	tvQuotaLimit: number | null;
	tvQuotaDays: number | null;
	musicQuotaLimit: number | null;
	musicQuotaDays: number | null;
	/** Own lists of this user; null inherits the global one, [] offers no choice. */
	selectableScoringProfileIds: string[] | null;
	selectableResolutions: DesiredQuality[] | null;
	/** 'none' lifts the global ceiling; null inherits it. */
	maxResolution: DesiredQuality | 'none' | null;
}

export async function getUserRequestSettings(
	userId: string
): Promise<{ settings: UserRequestSettings }> {
	const response = await apiGet<{ settings: UserRequestSettings }>(
		`/api/settings/users/${userId}/request-settings`
	);
	return { settings: response.settings };
}

export async function saveUserRequestSettings(
	userId: string,
	settings: Partial<UserRequestSettings>
): Promise<{ settings: UserRequestSettings }> {
	const response = await apiPut<{ settings: UserRequestSettings }>(
		`/api/settings/users/${userId}/request-settings`,
		settings
	);
	return { settings: response.settings };
}
