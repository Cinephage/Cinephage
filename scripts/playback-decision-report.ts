#!/usr/bin/env npx tsx
/**
 * Dry-run direct/remux/transcode report over a Cinephage SQLite database.
 *
 * Usage:
 *   npx tsx scripts/playback-decision-report.ts --db <path> [--episodes] [--json]
 *
 * Opens the database read-only (safe against a snapshot of a live instance) and
 * runs the playback decision engine for every local file against each built-in
 * device profile. Rows that only carry the legacy summary fall back to an
 * approximate inventory; the report says how many did, and rows that already
 * have `mediaInfo.streams` are reported as full coverage. No ffmpeg or ffprobe
 * is invoked - decisions come from persisted facts only.
 */

import Database from 'better-sqlite3';
import { inventoryFromMediaInfo } from '../src/lib/server/library/stream-inventory.js';
import {
	BUILT_IN_PROFILES,
	type BuiltInProfileId
} from '../src/lib/server/playback/device-profile.js';
import { decidePlayback } from '../src/lib/server/playback/decision.js';
import type { StreamInventory } from '../src/lib/types/playback.js';

function argValue(flag: string): string | undefined {
	const index = process.argv.indexOf(flag);
	return index >= 0 ? process.argv[index + 1] : undefined;
}

const dbPath = argValue('--db');
if (!dbPath) {
	console.error('Usage: tsx scripts/playback-decision-report.ts --db <path> [--episodes] [--json]');
	process.exit(1);
}
const includeEpisodes = process.argv.includes('--episodes');
const jsonOnly = process.argv.includes('--json');

interface Row {
	relative_path: string;
	media_info: string | null;
}

const sqlite = new Database(dbPath, { readonly: true, fileMustExist: true });

const movieRows = sqlite
	.prepare('SELECT relative_path, media_info FROM movie_files')
	.all() as Row[];
const episodeRows = includeEpisodes
	? (sqlite.prepare('SELECT relative_path, media_info FROM episode_files').all() as Row[])
	: [];

const profileIds = Object.keys(BUILT_IN_PROFILES) as BuiltInProfileId[];
const report = {
	db: dbPath,
	includeEpisodes,
	rows: { movies: movieRows.length, episodes: episodeRows.length },
	skipped: { placeholders: 0, noMediaInfo: 0, noVideo: 0, unparseable: 0 },
	inventory: { full: 0, approximate: 0 },
	profiles: {} as Record<
		string,
		{ direct: number; remux: number; transcode: number; reasons: Record<string, number> }
	>
};
for (const id of profileIds) {
	report.profiles[id] = { direct: 0, remux: 0, transcode: 0, reasons: {} };
}

function parseMediaInfo(raw: string | null): Record<string, unknown> | null {
	if (raw === null) return null;
	try {
		const parsed: unknown = JSON.parse(raw);
		if (parsed === null) return null;
		if (typeof parsed !== 'object') return null;
		return parsed as Record<string, unknown>;
	} catch {
		return null;
	}
}

const allRows = [...movieRows, ...episodeRows];
for (const row of allRows) {
	if (row.media_info === null) {
		report.skipped.noMediaInfo += 1;
		continue;
	}
	const mediaInfo = parseMediaInfo(row.media_info);
	if (mediaInfo === null) {
		report.skipped.unparseable += 1;
		continue;
	}
	const container = typeof mediaInfo.containerFormat === 'string' ? mediaInfo.containerFormat : '';
	if (row.relative_path.toLowerCase().endsWith('.strm') || container === 'strm') {
		report.skipped.placeholders += 1;
		continue;
	}
	const inventory: StreamInventory = inventoryFromMediaInfo(
		mediaInfo as Parameters<typeof inventoryFromMediaInfo>[0]
	);
	if (!inventory.video) {
		report.skipped.noVideo += 1;
		continue;
	}
	if (inventory.approximate === true) report.inventory.approximate += 1;
	else report.inventory.full += 1;

	for (const id of profileIds) {
		const decision = decidePlayback(inventory, BUILT_IN_PROFILES[id]);
		const bucket = report.profiles[id];
		bucket[decision.method] += 1;
		for (const reason of decision.reasons) {
			bucket.reasons[reason] = (bucket.reasons[reason] ?? 0) + 1;
		}
	}
}

if (jsonOnly) {
	console.log(JSON.stringify(report, null, 2));
	process.exit(0);
}

const considered = report.rows.movies + report.rows.episodes;
console.log(`Database: ${report.db}`);
console.log(
	`Rows: ${considered} considered (${report.rows.movies} movies${includeEpisodes ? `, ${report.rows.episodes} episodes` : ', episodes excluded'})`
);
console.log(
	`Skipped: ${report.skipped.placeholders} .strm placeholders, ${report.skipped.noMediaInfo} without media info, ${report.skipped.noVideo} without video facts, ${report.skipped.unparseable} unparseable`
);
console.log(
	`Inventory: ${report.inventory.full} full stream inventory, ${report.inventory.approximate} approximate (legacy summary)`
);
console.log('');
console.log('profile   direct  remux  transcode');
for (const id of profileIds) {
	const bucket = report.profiles[id];
	console.log(
		`${id.padEnd(9)} ${String(bucket.direct).padStart(6)}  ${String(bucket.remux).padStart(5)}  ${String(bucket.transcode).padStart(9)}`
	);
}
for (const id of profileIds) {
	console.log('');
	console.log(`Reasons on ${id}:`);
	const entries = Object.entries(report.profiles[id].reasons).sort((a, b) => b[1] - a[1]);
	if (entries.length === 0) {
		console.log('  (none)');
		continue;
	}
	for (const [reason, count] of entries) {
		console.log(`  ${reason}: ${count}`);
	}
}
