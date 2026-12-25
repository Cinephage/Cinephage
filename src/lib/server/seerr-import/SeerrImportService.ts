/**
 * Takes the request history of Seerr over from a copy of its database.
 *
 * History only: nothing here approves, searches, adds to the library or
 * notifies, and no row is written in a state a task would act on by itself.
 *
 * Only when asked, it also links the watchlists of the matched people with the
 * Plex tokens Seerr kept for them. These links start switched off, unless asked
 * to switch on what the person had switched on in Seerr. The tokens come from a
 * file the admin provides: such a link is trusted as far as that admin is.
 */

import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { ValidationError } from '#lib/errors/index.js';
import { createChildLogger } from '#lib/logging/index.js';
import { db } from '#lib/server/db/index.js';
import {
	mediaBrowserServers,
	movies,
	requests,
	seasons,
	series,
	user,
	userMediaServerLinks,
	watchlistAccounts,
	type NewRequestRecord
} from '#lib/server/db/schema.js';
import { getRequestService } from '#lib/server/requests/RequestService.js';
import { getSeriesLibraryState } from '#lib/server/requests/requestable.js';
import { findLibrarySeries, usesDefaultOrdering } from '#lib/server/requests/series-scope.js';
import { ACTIVE_REQUEST_STATUSES, type RequestStatus } from '#lib/server/requests/types.js';
import { sealTokens } from '#lib/server/watchlists/WatchlistService.js';
import type { DesiredQuality } from '#lib/types/library.js';
import type {
	AdoptResult,
	SeerrImportReport,
	SeerrSkipReason,
	SeerrSourceStatus,
	WatchlistCounts
} from '#lib/shared/seerr-import.js';
import {
	readSeerrHistory,
	readSeerrPlexTokens,
	type SeerrHistory,
	type SeerrRequest,
	type SeerrUser,
	type WatchlistKinds
} from './seerr-database.js';
import {
	lookUpTitles,
	placeholderTitle,
	seasonReader,
	titleKey,
	type FoundTitle,
	type SeasonReader,
	type TitleWanted
} from './tmdb-titles.js';

const logger = createChildLogger({ module: 'SeerrImport', logDomain: 'system' });

/** `file` is a file name in the folder import/seerr of the data directory. */
export const seerrImportSchema = z.strictObject({ file: z.string() });
export const seerrImportApplySchema = seerrImportSchema
	.extend({
		includePlexTokens: z.boolean().default(false),
		keepWatchlistSetting: z.boolean().default(false)
	})
	.refine((body) => body.includePlexTokens || !body.keepWatchlistSetting, {
		path: ['keepWatchlistSetting'],
		message: 'keepWatchlistSetting needs includePlexTokens'
	});

/** Seerr's MediaRequestStatus. */
const SOURCE_STATUS = new Map<unknown, SeerrSourceStatus>([
	[1, 'pending'],
	[2, 'approved'],
	[3, 'declined'],
	[4, 'failed'],
	[5, 'completed']
]);

const NOT_STARTED =
	'Imported from Seerr: approved there, but not wanted in the library here. Nothing was started; retry to request it.';
const FAILED_THERE = 'Imported from Seerr: the request had failed there';

interface Requester {
	userId: string;
	maxResolution: DesiredQuality | null;
	banned: boolean;
}

interface PlannedRequest {
	from: SeerrSourceStatus;
	placeholder: boolean;
	values: NewRequestRecord & { mediaType: 'movie' | 'series'; status: RequestStatus };
}

interface LibraryTitle {
	id: string;
	tmdbId: number;
	title: string;
	posterPath: string | null;
	year: number | null;
	monitored: boolean | null;
}

const isOpen = (status: string) => (ACTIVE_REQUEST_STATUSES as readonly string[]).includes(status);
/** Not finished in Seerr. Only these can become open requests here. */
const isOpenInSeerr = (status: SeerrSourceStatus) =>
	status !== 'completed' && status !== 'declined';

/** SQLite's "YYYY-MM-DD HH:MM:SS" is UTC; requests store ISO strings. */
function toIso(value: string): string | null {
	const zoned = /(Z|[+-]\d\d:?\d\d)$/.test(value) ? value : `${value.replace(' ', 'T')}Z`;
	const time = Date.parse(zoned);
	return Number.isNaN(time) ? null : new Date(time).toISOString();
}

const mediaTypeOf = (type: string) =>
	type === 'movie' ? 'movie' : type === 'tv' ? 'series' : null;

/**
 * What tells an imported request again in a later run: who asked for which
 * title, and when. Neither side changes these. The seasons are left out,
 * because an approval drops those TMDB no longer has.
 */
const identityOf = (
	requestedBy: string,
	mediaType: string,
	tmdbId: number | null,
	createdAt: string | null
) => `${requestedBy}|${mediaType}|${tmdbId}|${createdAt}`;

/** A request imported earlier that is still called by its TMDB number. */
interface Unnamed extends TitleWanted {
	id: string;
}

/** Plex account id -> Cinephage account, leaving out ids that are ambiguous. */
async function plexAccounts(): Promise<Map<string, Requester>> {
	const links = await db
		.select({
			plexId: userMediaServerLinks.serverUserId,
			userId: user.id,
			role: user.role,
			banned: user.banned
		})
		.from(userMediaServerLinks)
		.innerJoin(mediaBrowserServers, eq(mediaBrowserServers.id, userMediaServerLinks.serverId))
		.innerJoin(user, eq(user.id, userMediaServerLinks.userId))
		.where(eq(mediaBrowserServers.serverType, 'plex'));

	const accounts = new Map<string, Requester>();
	const ambiguous = new Set<string>();
	for (const { plexId, userId, role, banned } of links) {
		const known = accounts.get(plexId);
		if (known) {
			if (known.userId !== userId) ambiguous.add(plexId);
			continue;
		}
		const { maxResolution } = await getRequestService().getQualityLimits({
			id: userId,
			role: role === 'admin' ? 'admin' : 'user'
		});
		accounts.set(plexId, { userId, maxResolution, banned: Boolean(banned) });
	}
	for (const plexId of ambiguous) accounts.delete(plexId);
	return accounts;
}

async function libraryTitles(table: typeof movies | typeof series) {
	const rows: LibraryTitle[] = await db
		.select({
			id: table.id,
			tmdbId: table.tmdbId,
			title: table.title,
			posterPath: table.posterPath,
			year: table.year,
			monitored: table.monitored
		})
		.from(table);
	return new Map(rows.map((row) => [row.tmdbId, row]));
}

/**
 * The same for a series stored in another episode order, where a season of the
 * request is no season of the library: every episode it names that has no file
 * is monitored.
 */
async function episodesMonitored(tmdbId: number, wanted: number[]): Promise<boolean> {
	const state = await getSeriesLibraryState(tmdbId, wanted);
	return wanted.every(
		(season) => state.completeSeasons.has(season) || state.monitoredSeasons.has(season)
	);
}

/** Whether Cinephage's monitoring is after every one of these seasons. */
async function seasonsMonitored(seriesId: string, wanted: number[]): Promise<boolean> {
	const rows = await db
		.select({ number: seasons.seasonNumber, monitored: seasons.monitored })
		.from(seasons)
		.where(eq(seasons.seriesId, seriesId));
	const monitored = new Set(rows.filter((row) => row.monitored).map((row) => row.number));
	return wanted.every((season) => monitored.has(season));
}

async function targetStatus(
	from: SeerrSourceStatus,
	mediaType: 'movie' | 'series',
	wantedSeasons: number[],
	title: LibraryTitle | undefined,
	readSeasons: SeasonReader
): Promise<RequestStatus | 'order_unknown'> {
	if (from === 'completed') return 'fulfilled';
	if (from === 'declined' || from === 'failed') return from;

	const show = mediaType === 'series' && title ? await findLibrarySeries({ id: title.id }) : null;
	const reordered = show !== null && !usesDefaultOrdering(show);
	// Without TMDB's numbering nothing can be said about these seasons, and a
	// later run does not correct a status: leave the request to that run.
	if (reordered && !(await readSeasons(show.tmdbId, wantedSeasons))) return 'order_unknown';

	const complete =
		title !== undefined &&
		(await getRequestService().evaluatePredicate({
			id: '',
			mediaType,
			tmdbId: title.tmdbId,
			movieId: mediaType === 'movie' ? title.id : null,
			seriesId: mediaType === 'series' ? title.id : null,
			seasons: wantedSeasons,
			episodes: []
		}));
	if (complete) return 'fulfilled';
	if (from === 'pending') return 'pending';

	// An approved row without a library title would be failed, with a
	// notification, by the next sweep.
	const wanted =
		title?.monitored === true &&
		(mediaType === 'movie' ||
			(reordered
				? await episodesMonitored(title.tmdbId, wantedSeasons)
				: await seasonsMonitored(title.id, wantedSeasons)));
	return wanted ? 'approved' : 'failed';
}

interface TokenOwner {
	person: SeerrUser;
	userId: string;
}

const noneOn = () => ({ links: 0, movies: 0, series: 0 });

function countOn(counts: WatchlistCounts, { movies, series }: WatchlistKinds): void {
	if (movies || series) counts.links++;
	if (movies) counts.movies++;
	if (series) counts.series++;
}

/** Who of Seerr's users has an account here, and whose token can be taken over. */
async function matchPeople(history: SeerrHistory) {
	const accounts = await plexAccounts();
	const haveLink = new Set(
		(
			await db
				.select({ userId: watchlistAccounts.userId })
				.from(watchlistAccounts)
				.where(eq(watchlistAccounts.provider, 'plex'))
		).map(({ userId }) => userId)
	);
	const matched = new Map<number, Requester>();
	const unmatched = new Map<number, SeerrImportReport['users']['unmatched'][number]>();
	/** One per account: the first of Seerr's users with a usable token. */
	const tokenOwners = new Map<string, TokenOwner>();
	const tokens: SeerrImportReport['plexTokens'] = {
		available: 0,
		linked: 0,
		banned: 0,
		invalid: 0,
		watchlistOn: noneOn()
	};
	for (const person of history.users) {
		const { id, plexId, name, plexToken } = person;
		const account = plexId === null ? undefined : accounts.get(plexId);
		if (!account) {
			unmatched.set(id, { seerrId: id, name, requests: 0 });
			continue;
		}
		matched.set(id, account);
		const { userId, banned } = account;
		if (plexToken === null) continue;
		if (banned) tokens.banned++;
		else if (plexToken === 'invalid') tokens.invalid++;
		else if (!tokenOwners.has(userId)) {
			tokenOwners.set(userId, { person, userId });
			if (haveLink.has(userId)) tokens.linked++;
			else {
				tokens.available++;
				countOn(tokens.watchlistOn, person.watchlist);
			}
		}
	}
	return { matched, unmatched, tokenOwners: [...tokenOwners.values()], tokens };
}

async function plan(fileName: string, readSeasons: SeasonReader = seasonReader()) {
	const history = readSeerrHistory(fileName);
	const library = { movie: await libraryTitles(movies), series: await libraryTitles(series) };

	const { matched, unmatched, tokens } = await matchPeople(history);
	const matchedUser = (id: number | null) => (id === null ? undefined : matched.get(id));

	/** Null for a request of somebody without an account. */
	const sourceIdentity = (row: SeerrRequest) => {
		const requester = matchedUser(row.requestedById);
		const mediaType = mediaTypeOf(row.type);
		if (!requester || !mediaType) return null;
		return identityOf(requester.userId, mediaType, row.tmdbId, toIso(row.createdAt));
	};

	const inSource = new Set(history.requests.map(sourceIdentity));
	/** Imported by an earlier run, and whether they are still open here. */
	const imported = new Map<string, boolean>();
	const unnamed: Unnamed[] = [];
	/** Requests made in Cinephage, which history must not duplicate. */
	const own = new Map<string, { requestedBy: string; status: string; seasons: number[] }[]>();
	for (const row of await db.select().from(requests)) {
		const identity = identityOf(row.requestedBy, row.mediaType, row.tmdbId, row.createdAt);
		if (inSource.has(identity)) {
			imported.set(identity, imported.get(identity) === true || isOpen(row.status));
			const { id, tmdbId } = row;
			const mediaType = row.mediaType === 'movie' ? 'movie' : 'series';
			if (tmdbId !== null && row.title === placeholderTitle(tmdbId)) {
				unnamed.push({ id, mediaType, tmdbId });
			}
			continue;
		}
		const key = `${row.mediaType}:${row.tmdbId}`;
		const entry = {
			requestedBy: row.requestedBy,
			status: row.status,
			seasons: [
				...(row.seasons ?? []),
				...(row.episodes ?? []).map(({ seasonNumber }) => seasonNumber)
			]
		};
		const list = own.get(key);
		if (list) list.push(entry);
		else own.set(key, [entry]);
	}

	/** Requests of the file that keep a later one for the same title from being open too. */
	const earlier = new Map<string, { seasons: number[]; imported: boolean }[]>();

	const consider = async (row: SeerrRequest): Promise<PlannedRequest | SeerrSkipReason> => {
		const requester = matchedUser(row.requestedById);
		if (!requester) {
			const person = row.requestedById === null ? undefined : unmatched.get(row.requestedById);
			if (person) person.requests++;
			return 'unmatched_user';
		}
		if (row.is4k) return '4k';
		const mediaType = mediaTypeOf(row.type);
		if (!mediaType) return 'unsupported_type';
		const { tmdbId } = row;
		if (tmdbId === null || tmdbId <= 0) return 'missing_media';
		// Season 0 (specials) has no place in a request.
		const wantedSeasons =
			mediaType === 'series'
				? [...new Set(row.seasons.filter((season) => season > 0))].sort((a, b) => a - b)
				: [];
		if (mediaType === 'series' && wantedSeasons.length === 0) return 'no_seasons';
		const from = SOURCE_STATUS.get(row.status);
		if (!from) return 'unknown_status';
		const createdAt = toIso(row.createdAt);
		const updatedAt = toIso(row.updatedAt);
		if (!createdAt || !updatedAt) return 'invalid_date';

		const key = `${mediaType}:${tmdbId}`;
		const overlaps = (other: { seasons: number[] }) =>
			mediaType === 'movie' || other.seasons.some((season) => wantedSeasons.includes(season));
		const holdOpen = (entry: { imported: boolean }) =>
			earlier.set(key, [...(earlier.get(key) ?? []), { ...entry, seasons: wantedSeasons }]);

		const openHere = imported.get(identityOf(requester.userId, mediaType, tmdbId, createdAt));
		if (openHere !== undefined) {
			if (openHere || isOpenInSeerr(from)) holdOpen({ imported: true });
			return 'already_imported';
		}

		const title = library[mediaType].get(tmdbId);
		const status = await targetStatus(from, mediaType, wantedSeasons, title, readSeasons);
		if (status === 'order_unknown') return status;
		const duplicate = (own.get(key) ?? []).some(
			(other) =>
				overlaps(other) &&
				(other.requestedBy === requester.userId || (isOpen(status) && isOpen(other.status)))
		);
		// What an earlier run left out for an open request stays out, even if that
		// request was decided here since.
		const second = (earlier.get(key) ?? []).some(
			(other) => overlaps(other) && (other.imported ? isOpenInSeerr(from) : isOpen(status))
		);
		if (duplicate || second) return 'already_requested';
		if (isOpen(status)) holdOpen({ imported: false });

		const decided = from !== 'pending';
		return {
			from,
			placeholder: !title,
			values: {
				mediaType,
				tmdbId,
				title: title?.title ?? placeholderTitle(tmdbId),
				posterPath: title?.posterPath ?? null,
				year: title?.year ?? null,
				movieId: mediaType === 'movie' ? title?.id : null,
				seriesId: mediaType === 'series' ? title?.id : null,
				status,
				seasons: mediaType === 'series' ? wantedSeasons : null,
				episodes: mediaType === 'series' ? [] : null,
				requestedBy: requester.userId,
				decidedBy: decided ? matchedUser(row.modifiedById)?.userId : null,
				decidedAt: decided ? updatedAt : null,
				fulfilledAt: status === 'fulfilled' ? updatedAt : null,
				failureReason:
					status === 'failed' ? (from === 'failed' ? FAILED_THERE : NOT_STARTED) : null,
				// Only an open request can still lead to a download, which then has to
				// respect the ceiling of its requester.
				maxResolution: isOpen(status) ? requester.maxResolution : null,
				// History must not use up anybody's quota.
				ignoreQuota: true,
				// An old request would expire at once.
				expiresAt: null,
				createdAt,
				updatedAt
			}
		};
	};

	const planned: PlannedRequest[] = [];
	const skipped: SeerrImportReport['requests']['skipped'] = {};
	// The first of two open requests for a title is the one that counts.
	const createdAt = new Map(history.requests.map((row) => [row, toIso(row.createdAt) ?? '']));
	const inOrder = [...history.requests].sort(
		(a, b) => createdAt.get(a)!.localeCompare(createdAt.get(b)!) || a.id - b.id
	);
	for (const row of inOrder) {
		const result = await consider(row);
		if (typeof result === 'string') skipped[result] = (skipped[result] ?? 0) + 1;
		else planned.push(result);
	}

	const statuses = new Map<string, SeerrImportReport['requests']['statuses'][number]>();
	for (const { from, values } of planned) {
		const key = `${from}:${values.status}`;
		const entry = statuses.get(key) ?? { from, to: values.status, movie: 0, series: 0 };
		entry[values.mediaType]++;
		statuses.set(key, entry);
	}

	const report: SeerrImportReport = {
		applied: false,
		users: { matched: matched.size, unmatched: [...unmatched.values()] },
		requests: {
			total: history.requests.length,
			imported: planned.length,
			statuses: [...statuses.values()],
			skipped,
			withoutTitle: planned.filter(({ placeholder }) => placeholder).length,
			named: 0,
			unnamedBefore: unnamed.length,
			namedBefore: 0
		},
		plexTokens: tokens
	};

	/** What TMDB has to be asked: the library knows nothing about these. */
	const wanted: TitleWanted[] = [
		...planned
			.filter(({ placeholder }) => placeholder)
			.map(({ values }) => ({ mediaType: values.mediaType, tmdbId: values.tmdbId! })),
		...unnamed.filter(({ mediaType, tmdbId }) => !library[mediaType].has(tmdbId))
	];
	return { report, planned, unnamed, library, wanted };
}

/**
 * Link the watchlist of each person with the token Seerr kept. The value goes
 * into the encrypted column and nowhere else, so a failure is only counted: its
 * message could carry what was passed in.
 */
function adoptPlexTokens(fileName: string, owners: TokenOwner[], keepWatchlistSetting: boolean) {
	const results: Partial<Record<AdoptResult, number>> = {};
	const switchedOn = noneOn();
	let tokens: Map<number, string>;
	try {
		tokens = readSeerrPlexTokens(fileName);
	} catch {
		// This must not keep the history from being imported.
		logger.warn('[SeerrImport] Could not read the Plex tokens');
		return { results: { not_read: owners.length }, switchedOn };
	}
	for (const { person, userId } of owners) {
		const accessToken = tokens.get(person.id);
		if (accessToken === undefined) continue;
		let result: AdoptResult;
		try {
			const id = randomUUID();
			const { changes } = db
				.insert(watchlistAccounts)
				.values({
					id,
					userId,
					provider: 'plex',
					username: person.plexUsername,
					...sealTokens(id, { accessToken, refreshToken: null, expiresAt: null }),
					...watchlistSwitches(keepWatchlistSetting ? person.watchlist : null)
				})
				// One link per person and service: theirs may be newer.
				.onConflictDoNothing()
				.run();
			result = changes > 0 ? 'adopted' : 'kept_existing';
			if (changes > 0 && keepWatchlistSetting) countOn(switchedOn, person.watchlist);
		} catch {
			// Nothing of the error: its message could carry the token.
			if (!results.failed) logger.warn('[SeerrImport] Could not store a Plex link');
			result = 'failed';
		}
		results[result] = (results[result] ?? 0) + 1;
	}
	return { results, switchedOn };
}

/**
 * Off, unless the person had it on in Seerr and that is to be kept. A link that
 * stays off keeps both media types, as one made by hand has them.
 */
function watchlistSwitches(had: WatchlistKinds | null) {
	if (!had || !(had.movies || had.series)) return { enabled: false };
	return { enabled: true, requestMovies: had.movies, requestSeries: had.series };
}

export class SeerrImportService {
	/** One import at a time, so two cannot plan from the same state. */
	private queue: Promise<unknown> = Promise.resolve();

	/** What an import would do. Writes nothing. */
	async preview(fileName: string): Promise<SeerrImportReport> {
		return (await plan(fileName)).report;
	}

	async apply(
		fileName: string,
		options: { includePlexTokens?: boolean; keepWatchlistSetting?: boolean } = {}
	): Promise<SeerrImportReport> {
		// First, and without a plan: making one can already wait for TMDB, and the
		// links must not wait for it or depend on it. They need no turn either, as
		// an existing link is never changed.
		const links = options.includePlexTokens
			? await this.linkWatchlists(fileName, options.keepWatchlistSetting === true)
			: undefined;
		// Asked before the import takes its turn, so that waiting for TMDB holds
		// nothing up. The plan is made again afterwards.
		const readSeasons = seasonReader();
		const found = await lookUpTitles((await plan(fileName, readSeasons)).wanted);
		const run = this.queue.then(() => this.applyNow(fileName, found, readSeasons, links));
		this.queue = run.catch(() => undefined);
		return run;
	}

	/** The report of the links is the one from before they were made. */
	private async linkWatchlists(
		fileName: string,
		keepWatchlistSetting: boolean
	): Promise<SeerrImportReport['plexTokens']> {
		const history = readSeerrHistory(fileName);
		// Refused before anything is written: links switched off without a word
		// would not be what was asked for.
		if (keepWatchlistSetting && history.missingForWatchlist.length > 0) {
			throw new ValidationError(
				`keepWatchlistSetting cannot be used with this file, which lacks: ${history.missingForWatchlist.join(', ')}`
			);
		}
		const { tokenOwners, tokens } = await matchPeople(history);
		const { results, switchedOn } = adoptPlexTokens(fileName, tokenOwners, keepWatchlistSetting);
		const report = { ...tokens, results, ...(keepWatchlistSetting && { switchedOn }) };
		// At once: the links stay, also if the import of the history fails.
		logger.info({ plexTokens: report }, '[SeerrImport] Linked watchlists');
		return report;
	}

	private async applyNow(
		fileName: string,
		found: Map<string, FoundTitle>,
		readSeasons: SeasonReader,
		links: SeerrImportReport['plexTokens'] | undefined
	): Promise<SeerrImportReport> {
		const { report, planned, unnamed, library } = await plan(fileName, readSeasons);
		let named = 0;
		let namedBefore = 0;
		db.transaction((tx) => {
			for (const { values, placeholder } of planned) {
				const title = placeholder
					? found.get(titleKey(values.mediaType, values.tmdbId!))
					: undefined;
				if (title) named++;
				tx.insert(requests)
					.values({ ...values, ...title })
					.run();
			}
			for (const { id, mediaType, tmdbId } of unnamed) {
				const inLibrary = library[mediaType].get(tmdbId);
				const title = inLibrary
					? { title: inLibrary.title, posterPath: inLibrary.posterPath, year: inLibrary.year }
					: found.get(titleKey(mediaType, tmdbId));
				if (!title) continue;
				// Only the name: `updatedAt` orders the request list, and nothing
				// has happened to the request.
				const { changes } = tx
					.update(requests)
					.set(title)
					.where(and(eq(requests.id, id), eq(requests.title, placeholderTitle(tmdbId))))
					.run();
				namedBefore += changes;
			}
		});
		const counts = { ...report.requests, named, namedBefore };
		if (links) report.plexTokens = links;
		logger.info(
			{
				imported: planned.length,
				skipped: counts.skipped,
				named,
				namedBefore
			},
			'[SeerrImport] Imported the request history'
		);
		return { ...report, applied: true, requests: counts };
	}
}

let instance: SeerrImportService | null = null;

export function getSeerrImportService(): SeerrImportService {
	return (instance ??= new SeerrImportService());
}
