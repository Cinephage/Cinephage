/**
 * Read access to a copy of a Seerr database. The file is opened read-only,
 * and its tables and columns are checked before any row is read.
 */

import { accessSync, constants, lstatSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { AppError, NotFoundError, ValidationError } from '#lib/errors/index.js';

/** A bare file name: no separators, and no leading dot, so no "..". */
const FILE_NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}$/;

/** Far beyond any real installation; reading is synchronous and in memory. */
const MAX_BYTES = 512 * 1024 * 1024;
const MAX_ROWS = 500_000;

const REQUIRED_COLUMNS: Record<string, string[]> = {
	user: ['id', 'plexId', 'username', 'plexUsername', 'jellyfinUsername'],
	media: ['id', 'tmdbId'],
	media_request: [
		'id',
		'status',
		'createdAt',
		'updatedAt',
		'type',
		'mediaId',
		'requestedById',
		'modifiedById',
		'is4k'
	],
	season_request: ['requestId', 'seasonNumber']
};

/**
 * Read only for the watchlist links, so a file may lack them: the history does
 * not depend on them. Without the token column nobody has a token, and without
 * the rest nobody had the watchlist on.
 */
const OPTIONAL_COLUMNS: Record<string, string[]> = {
	user: ['plexToken', 'permissions'],
	user_settings: ['userId', 'watchlistSyncMovies', 'watchlistSyncTv']
};

export interface SeerrUser {
	id: number;
	plexId: string | null;
	/** The name Seerr shows. Never an e-mail address. */
	name: string;
	/** Their Plex name, if it is not an e-mail address. */
	plexUsername: string | null;
	/**
	 * Whether a Plex token is stored, and whether it looks like one. The token
	 * itself is read separately.
	 */
	plexToken: 'usable' | 'invalid' | null;
	/** What Seerr requested by itself from this person's Plex watchlist. */
	watchlist: WatchlistKinds;
}

export interface WatchlistKinds {
	movies: boolean;
	series: boolean;
}

/**
 * What a Plex token is made of: the classic 20 characters and the newer JWTs
 * alike. A value goes into a request header, and one that does not fit there
 * would be repeated in the error that gets logged.
 */
const PLEX_TOKEN = /^[A-Za-z0-9._-]{1,4096}$/;
const HAS_TOKEN = `typeof(plexToken) = 'text' AND plexToken <> ''`;
/** PLEX_TOKEN in SQL, so that a value is judged without being read. As blobs, past any NUL. */
const USABLE_TOKEN = `${HAS_TOKEN}
	AND length(CAST(plexToken AS BLOB)) <= 4096
	AND instr(CAST(plexToken AS BLOB), x'00') = 0
	AND plexToken NOT GLOB '*[^A-Za-z0-9._-]*'`;

/** Seerr's Permission bits (server/lib/permissions.ts). */
const ADMIN = 2;
const REQUEST = 32;
const REQUEST_MOVIE = 262144;
const REQUEST_TV = 524288;
const AUTO_REQUEST = 8388608;
const AUTO_REQUEST_MOVIE = 16777216;
const AUTO_REQUEST_TV = 33554432;

/**
 * Seerr's own rule, per media type: the person's setting is on, they may have
 * requests made for them (server/lib/watchlistsync.ts), and they may request
 * (server/entity/MediaRequest.ts). An admin has every permission. Anything
 * missing or unexpected means off.
 */
function watchlistKinds(
	permissions: unknown,
	settings: { movies: unknown; series: unknown } | undefined
): WatchlistKinds {
	// A whole number that the bit operations take as it is: 2.5 would read as ADMIN.
	const value = Number.isSafeInteger(permissions) ? (permissions as number) : 0;
	const bits = value >= 0 && value < 2 ** 31 ? value : 0;
	const may = (any: number) => (bits & (ADMIN | any)) !== 0;
	return {
		movies:
			settings?.movies === 1 &&
			may(AUTO_REQUEST | AUTO_REQUEST_MOVIE) &&
			may(REQUEST | REQUEST_MOVIE),
		series:
			settings?.series === 1 && may(AUTO_REQUEST | AUTO_REQUEST_TV) && may(REQUEST | REQUEST_TV)
	};
}

export interface SeerrRequest {
	id: number;
	status: number;
	createdAt: string;
	updatedAt: string;
	type: string;
	tmdbId: number | null;
	requestedById: number | null;
	modifiedById: number | null;
	is4k: boolean;
	seasons: number[];
}

export interface SeerrHistory {
	users: SeerrUser[];
	/** What the file lacks to tell who had the watchlist on in Seerr. */
	missingForWatchlist: string[];
	requests: SeerrRequest[];
}

function importFolder(): string {
	return join(process.env.DATA_DIR || 'data', 'import', 'seerr');
}

/**
 * The path of the file, refusing a link anywhere below the data directory: it
 * would let a name point anywhere on the system. SQLite would follow one in
 * the place of its side files too.
 */
function checkedPath(fileName: string): string {
	if (!FILE_NAME.test(fileName)) {
		throw new ValidationError('The file must be a plain file name in the import folder');
	}
	const folder = importFolder();
	const path = join(folder, fileName);
	const sideFiles = ['-wal', '-shm', '-journal'].map((suffix) => path + suffix);
	let size = 0;
	for (const part of [dirname(folder), folder, path, ...sideFiles]) {
		const stats = lstatSync(part, { throwIfNoEntry: false });
		if (stats?.isSymbolicLink()) {
			throw new ValidationError(`${basename(part)} is a link, which the import does not follow`);
		}
		if (part === path && !stats) throw new NotFoundError(`File ${fileName} in the import folder`);
		if (part.startsWith(path) && stats && !stats.isFile()) {
			throw new ValidationError(`${basename(part)} is not a regular file`);
		}
		if (stats?.isFile()) size += stats.size;
	}
	if (size > MAX_BYTES) throw new ValidationError(`${fileName} is too large to be read`);
	return path;
}

/** Returns the optional tables and columns the file does not have. */
function checkTables(sqlite: Database.Database): Set<string> {
	// A view or a virtual table could compute rows without end. Neither has a
	// place in the file of its own, which every ordinary table has. Looked up as
	// SQLite resolves a name: in any capitals, among tables and views.
	const ordinary = sqlite
		.prepare(
			`SELECT type = 'table' AND rootpage > 0 AND sql LIKE 'CREATE TABLE %'
			FROM sqlite_schema WHERE name = ? COLLATE NOCASE AND type IN ('table', 'view')`
		)
		.pluck();
	const columns = sqlite.prepare('SELECT name FROM pragma_table_info(?)').pluck();
	const absent = new Set<string>();
	const tables = new Set([...Object.keys(REQUIRED_COLUMNS), ...Object.keys(OPTIONAL_COLUMNS)]);
	for (const table of tables) {
		const required = REQUIRED_COLUMNS[table];
		// First, as already asking a virtual table for its columns runs its module.
		const found = ordinary.all(table);
		if (found.length === 0) {
			if (required) {
				throw new ValidationError(`Not a Seerr database: there is no table ${table}`);
			}
			absent.add(`table ${table}`);
			continue;
		}
		if (found.length > 1 || found[0] !== 1) {
			throw new ValidationError(`Not a Seerr database: ${table} is not an ordinary table`);
		}
		const present = new Set(columns.all(table) as string[]);
		const missing = (required ?? []).filter((column) => !present.has(column));
		if (missing.length > 0) {
			throw new ValidationError(`Not a Seerr database: table ${table} lacks ${missing.join(', ')}`);
		}
		for (const column of OPTIONAL_COLUMNS[table] ?? []) {
			if (!present.has(column)) absent.add(`${table}.${column}`);
		}
		const rows = sqlite
			.prepare(`SELECT count(1) FROM (SELECT 1 FROM "${table}" LIMIT ${MAX_ROWS + 1})`)
			.pluck()
			.get() as number;
		if (rows > MAX_ROWS) {
			throw new ValidationError(`Table ${table} has too many rows to be read`);
		}
	}
	return absent;
}

function isWritable(folder: string): boolean {
	try {
		accessSync(folder, constants.W_OK);
		return true;
	} catch {
		return false;
	}
}

/** Why a file could not be read, without repeating anything from inside it. */
function refusal(fileName: string, error: unknown): AppError {
	if (error instanceof AppError) return error;
	const code = (error as { code?: unknown } | null)?.code;
	const reason = typeof code === 'string' ? code : 'unexpected content';
	if (/^(SQLITE_CANTOPEN|SQLITE_READONLY|EACCES|EPERM)/.test(reason)) {
		if (!isWritable(importFolder())) {
			return new ValidationError(
				`The import folder is not writable (${reason}). SQLite has to create files beside the copy: make ${importFolder()} writable for Cinephage`
			);
		}
		return new ValidationError(
			`${fileName} cannot be opened (${reason}): check that Cinephage may read it and the files beside it`
		);
	}
	return new ValidationError(
		`${fileName} cannot be read as an SQLite database (${reason}). Copy it again with Seerr stopped`
	);
}

/** Open the file read-only, check it, read from it and close it again. */
function readFrom<T>(
	fileName: string,
	read: (sqlite: Database.Database, absent: Set<string>) => T
): T {
	let sqlite: Database.Database | undefined;
	try {
		sqlite = new Database(checkedPath(fileName), { readonly: true, fileMustExist: true });
		// The schema comes with the file: let it call nothing.
		sqlite.pragma('trusted_schema = OFF');
		return read(sqlite, checkTables(sqlite));
	} catch (error) {
		throw refusal(fileName, error);
	} finally {
		sqlite?.close();
	}
}

const integerOrNull = (value: unknown) => (Number.isSafeInteger(value) ? (value as number) : null);
const text = (value: unknown) => (typeof value === 'string' ? value : '');
/** Plex uses the e-mail address as the name of an account without one. */
const publicName = (value: unknown) => (text(value).includes('@') ? '' : text(value));

export function readSeerrHistory(fileName: string): SeerrHistory {
	return readFrom(fileName, (sqlite, absent) => {
		const permissions = absent.has('user.permissions') ? 'NULL AS permissions' : 'permissions';
		const users = sqlite
			.prepare(
				`SELECT id, plexId, username, plexUsername, jellyfinUsername, ${permissions}
				FROM "user" WHERE typeof(id) = 'integer' ORDER BY id`
			)
			.all() as Record<
			'id' | 'plexId' | 'username' | 'plexUsername' | 'jellyfinUsername' | 'permissions',
			unknown
		>[];

		const idsWhere = (condition: string) =>
			new Set(
				absent.has('user.plexToken')
					? []
					: sqlite.prepare(`SELECT id FROM "user" WHERE ${condition}`).pluck().all()
			);
		const withToken = idsWhere(HAS_TOKEN);
		const usable = idsWhere(USABLE_TOKEN);

		/** Undefined for a person with more than one row: which one counts is unknown. */
		const settings = new Map<unknown, { movies: unknown; series: unknown } | undefined>();
		const missingForWatchlist = [...absent].filter((name) => name !== 'user.plexToken');
		const settingsRows = missingForWatchlist.some((name) => name.includes('user_settings'))
			? []
			: (sqlite
					.prepare('SELECT userId, watchlistSyncMovies, watchlistSyncTv FROM user_settings')
					.all() as Record<'userId' | 'watchlistSyncMovies' | 'watchlistSyncTv', unknown>[]);
		for (const row of settingsRows) {
			settings.set(
				row.userId,
				settings.has(row.userId)
					? undefined
					: { movies: row.watchlistSyncMovies, series: row.watchlistSyncTv }
			);
		}

		const seasons = new Map<number, number[]>();
		for (const row of sqlite
			.prepare('SELECT requestId, seasonNumber FROM season_request')
			.all() as { requestId: number; seasonNumber: unknown }[]) {
			const season = integerOrNull(row.seasonNumber);
			if (season === null) continue;
			const list = seasons.get(row.requestId);
			if (list) list.push(season);
			else seasons.set(row.requestId, [season]);
		}

		const requests = sqlite
			.prepare(
				`SELECT r.id, r.status, r.createdAt, r.updatedAt, r.type, m.tmdbId,
					r.requestedById, r.modifiedById, r.is4k
				FROM media_request r LEFT JOIN media m ON m.id = r.mediaId
				ORDER BY r.id`
			)
			.all() as (Omit<SeerrRequest, 'is4k' | 'seasons'> & { is4k: unknown })[];

		return {
			missingForWatchlist,
			users: users.map((row) => ({
				id: row.id as number,
				plexId: integerOrNull(row.plexId)?.toString() ?? null,
				name:
					publicName(row.username) ||
					publicName(row.plexUsername) ||
					publicName(row.jellyfinUsername) ||
					`user ${row.id}`,
				plexUsername: publicName(row.plexUsername) || null,
				plexToken: usable.has(row.id) ? 'usable' : withToken.has(row.id) ? 'invalid' : null,
				watchlist: watchlistKinds(row.permissions, settings.get(row.id))
			})),
			requests: requests.map((row) => ({
				...row,
				createdAt: text(row.createdAt),
				updatedAt: text(row.updatedAt),
				type: text(row.type),
				tmdbId: integerOrNull(row.tmdbId),
				is4k: Boolean(row.is4k),
				seasons: seasons.get(row.id) ?? []
			}))
		};
	});
}

/** The usable Plex tokens by Seerr user id. Read only to hand them on. */
export function readSeerrPlexTokens(fileName: string): Map<number, string> {
	return readFrom(fileName, (sqlite, absent) => {
		if (absent.has('user.plexToken')) return new Map();
		const rows = sqlite.prepare(`SELECT id, plexToken FROM "user" WHERE ${USABLE_TOKEN}`).all() as {
			id: number;
			plexToken: string;
		}[];
		// Checked again here: this is what gets stored and later sent.
		return new Map(
			rows.filter((row) => PLEX_TOKEN.test(row.plexToken)).map((row) => [row.id, row.plexToken])
		);
	});
}
