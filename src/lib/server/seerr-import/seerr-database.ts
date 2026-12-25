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

export interface SeerrUser {
	id: number;
	plexId: string | null;
	/** The name Seerr shows. Never an e-mail address. */
	name: string;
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

function checkTables(sqlite: Database.Database): void {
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
	for (const [table, required] of Object.entries(REQUIRED_COLUMNS)) {
		// First, as already asking a virtual table for its columns runs its module.
		const found = ordinary.all(table);
		if (found.length === 0) {
			throw new ValidationError(`Not a Seerr database: there is no table ${table}`);
		}
		if (found.length > 1 || found[0] !== 1) {
			throw new ValidationError(`Not a Seerr database: ${table} is not an ordinary table`);
		}
		const present = new Set(columns.all(table) as string[]);
		const missing = required.filter((column) => !present.has(column));
		if (missing.length > 0) {
			throw new ValidationError(`Not a Seerr database: table ${table} lacks ${missing.join(', ')}`);
		}
		const rows = sqlite
			.prepare(`SELECT count(1) FROM (SELECT 1 FROM "${table}" LIMIT ${MAX_ROWS + 1})`)
			.pluck()
			.get() as number;
		if (rows > MAX_ROWS) {
			throw new ValidationError(`Table ${table} has too many rows to be read`);
		}
	}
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
function readFrom<T>(fileName: string, read: (sqlite: Database.Database) => T): T {
	let sqlite: Database.Database | undefined;
	try {
		sqlite = new Database(checkedPath(fileName), { readonly: true, fileMustExist: true });
		// The schema comes with the file: let it call nothing.
		sqlite.pragma('trusted_schema = OFF');
		checkTables(sqlite);
		return read(sqlite);
	} catch (error) {
		throw refusal(fileName, error);
	} finally {
		sqlite?.close();
	}
}

const integerOrNull = (value: unknown) => (Number.isSafeInteger(value) ? (value as number) : null);
const text = (value: unknown) => (typeof value === 'string' ? value : '');

export function readSeerrHistory(fileName: string): SeerrHistory {
	return readFrom(fileName, (sqlite) => {
		const users = sqlite
			.prepare(
				`SELECT id, plexId, username, plexUsername, jellyfinUsername
				FROM "user" WHERE typeof(id) = 'integer' ORDER BY id`
			)
			.all() as Record<
			'id' | 'plexId' | 'username' | 'plexUsername' | 'jellyfinUsername',
			unknown
		>[];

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
			users: users.map((row) => ({
				id: row.id as number,
				plexId: integerOrNull(row.plexId)?.toString() ?? null,
				// Plex uses the e-mail address as the name of an account without one.
				name:
					[row.username, row.plexUsername, row.jellyfinUsername]
						.map(text)
						.find((name) => name && !name.includes('@')) ?? `user ${row.id}`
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
