#!/usr/bin/env npx tsx
/**
 * Backfill the per-track stream inventory (`mediaInfo.streams`) for local
 * library files that were probed before the inventory existed.
 *
 * Usage:
 *   npx tsx scripts/backfill-media-streams.ts --db <path> [--limit N] [--force] [--dry-run]
 *
 * Each eligible file is re-probed through MediaInfoService (which respects the
 * single-job ffprobe semaphore, so the run is naturally paced) and its
 * `media_info` JSON is rewritten with the fresh summary plus the inventory.
 * `.strm` placeholders are skipped; rows that already carry `streams` are
 * skipped unless --force is given. Run it against the app's own database file
 * while the service is stopped or during a quiet window.
 */

import Database from 'better-sqlite3';
import { join } from 'node:path';
import { mediaInfoService } from '../src/lib/server/library/media-info.js';

function argValue(flag: string): string | undefined {
	const index = process.argv.indexOf(flag);
	return index >= 0 ? process.argv[index + 1] : undefined;
}

const dbPath = argValue('--db');
if (!dbPath) {
	console.error(
		'Usage: tsx scripts/backfill-media-streams.ts --db <path> [--limit N] [--force] [--dry-run]'
	);
	process.exit(1);
}
const limitRaw = argValue('--limit');
const parsedLimit = limitRaw ? Number.parseInt(limitRaw, 10) : undefined;
const limit = parsedLimit !== undefined && Number.isFinite(parsedLimit) ? parsedLimit : undefined;
const force = process.argv.includes('--force');
const dryRun = process.argv.includes('--dry-run');

interface FileRow {
	id: string;
	relative_path: string;
	media_info: string | null;
	root_path: string | null;
	folder_path: string | null;
}

type TableName = 'movie_files' | 'episode_files';

function parseMediaInfo(raw: string | null): Record<string, unknown> | null {
	if (!raw) return null;
	try {
		const parsed: unknown = JSON.parse(raw);
		if (parsed === null) return null;
		if (typeof parsed !== 'object') return null;
		return parsed as Record<string, unknown>;
	} catch {
		return null;
	}
}

const sqlite = new Database(dbPath);
sqlite.pragma('busy_timeout = 5000');

const movieRows = sqlite
	.prepare(
		`SELECT mf.id AS id, mf.relative_path AS relative_path, mf.media_info AS media_info,
		        r.path AS root_path, m.path AS folder_path
		 FROM movie_files mf
		 JOIN movies m ON m.id = mf.movie_id
		 LEFT JOIN root_folders r ON r.id = m.root_folder_id`
	)
	.all() as FileRow[];

const episodeRows = sqlite
	.prepare(
		`SELECT ef.id AS id, ef.relative_path AS relative_path, ef.media_info AS media_info,
		        r.path AS root_path, s.path AS folder_path
		 FROM episode_files ef
		 JOIN series s ON s.id = ef.series_id
		 LEFT JOIN root_folders r ON r.id = s.root_folder_id`
	)
	.all() as FileRow[];

const summary = {
	dryRun,
	totalRows: movieRows.length + episodeRows.length,
	placeholdersSkipped: 0,
	alreadyHasStreams: 0,
	unresolvedPath: 0,
	candidates: 0,
	selected: 0,
	probed: 0,
	updated: 0,
	failed: 0
};

const pending: Array<{
	table: TableName;
	row: FileRow;
	absolutePath: string;
}> = [];

function collect(table: TableName, rows: FileRow[]): void {
	for (const row of rows) {
		const relativeLower = row.relative_path.toLowerCase();
		const mediaInfo = parseMediaInfo(row.media_info);
		const container =
			typeof mediaInfo?.containerFormat === 'string' ? mediaInfo.containerFormat : '';
		if (relativeLower.endsWith('.strm') || container === 'strm') {
			summary.placeholdersSkipped += 1;
			continue;
		}
		if (mediaInfo?.streams !== undefined && !force) {
			summary.alreadyHasStreams += 1;
			continue;
		}
		if (!row.root_path || !row.folder_path) {
			summary.unresolvedPath += 1;
			continue;
		}
		summary.candidates += 1;
		pending.push({
			table,
			row,
			absolutePath: join(row.root_path, row.folder_path, row.relative_path)
		});
	}
}

collect('movie_files', movieRows);
collect('episode_files', episodeRows);

const selected = limit !== undefined ? pending.slice(0, limit) : pending;
summary.selected = selected.length;

if (!dryRun) {
	const updateMovie = sqlite.prepare('UPDATE movie_files SET media_info = ? WHERE id = ?');
	const updateEpisode = sqlite.prepare('UPDATE episode_files SET media_info = ? WHERE id = ?');

	for (const item of selected) {
		const info = await mediaInfoService.extractMediaInfo(item.absolutePath);
		summary.probed += 1;
		if (!info) {
			summary.failed += 1;
			console.warn(`[backfill] probe failed: ${item.absolutePath}`);
			continue;
		}
		if (!info.streams) {
			summary.failed += 1;
			console.warn(`[backfill] no stream inventory produced: ${item.absolutePath}`);
			continue;
		}
		const statement = item.table === 'movie_files' ? updateMovie : updateEpisode;
		statement.run(JSON.stringify(info), item.row.id);
		summary.updated += 1;
	}
}

console.log(JSON.stringify(summary, null, 2));
