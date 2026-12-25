/**
 * Server-owned user playlists (owner decision 2026-12-21).
 *
 * The player renders and queues these lists and keeps no playlist store of its
 * own. Two shapes share one table: a static playlist (items added, removed,
 * reordered) and a smart playlist (`rule_json` set, items computed from the
 * rule on every read; see `playlist-rules.ts`). Static lists are writeable;
 * smart lists reject item writes and change only through their rule.
 *
 * Every read and write is scoped to the owner. A track appears at most once in
 * a static playlist (adding an existing track is a no-op), positions are
 * contiguous from zero, and a playlist holds at most MAX_PLAYLIST_ITEMS tracks.
 */
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { db } from '#lib/server/db/index.js';
import {
	musicPlaylistItems,
	musicPlaylists,
	tracks,
	type MusicPlaylistRecord
} from '#lib/server/db/schema.js';
import { NotFoundError, ValidationError } from '#lib/errors/index.js';
import { listTrackCardsByIds, type MusicTrackCard } from './track-cards.js';
import { evaluatePlaylistRule, normalizeRule, type PlaylistRule } from './playlist-rules.js';

export const MAX_PLAYLIST_ITEMS = 500;
const MAX_NAME_LENGTH = 200;
const MAX_DESCRIPTION_LENGTH = 1000;

export type PlaylistVisibility = 'private' | 'household' | 'public_link';

export interface MusicPlaylistSummary {
	id: string;
	name: string;
	description: string | null;
	visibility: PlaylistVisibility;
	/** True when items are computed from `rule` instead of stored. */
	smart: boolean;
	trackCount: number;
	/** Sum of the tracks' durations in seconds. */
	duration: number;
	updatedAt: string;
	coverUrl: string | null;
}

export interface MusicPlaylistItemView extends MusicTrackCard {
	position: number;
	addedAt: string;
}

export interface MusicPlaylistDetail extends MusicPlaylistSummary {
	createdAt: string;
	rule: PlaylistRule | null;
	items: MusicPlaylistItemView[];
}

/**
 * A stored rule, parsed back to a validated shape. A row written by this
 * module always parses; an unreadable rule is treated as no rule rather than
 * failing the whole playlist read.
 */
function storedRule(row: MusicPlaylistRecord): PlaylistRule | null {
	if (!row.ruleJson) return null;
	try {
		return normalizeRule(JSON.parse(row.ruleJson));
	} catch {
		return null;
	}
}

function trimmedName(name: unknown): string {
	if (typeof name !== 'string') throw new ValidationError('Playlist name is required');
	const value = name.trim();
	if (!value) throw new ValidationError('Playlist name is required');
	if (value.length > MAX_NAME_LENGTH) {
		throw new ValidationError(`Playlist name must be ${MAX_NAME_LENGTH} characters or fewer`);
	}
	return value;
}

function cleanDescription(value: unknown): string | null {
	if (value === undefined || value === null) return null;
	if (typeof value !== 'string') throw new ValidationError('Description must be text');
	const trimmed = value.trim();
	if (!trimmed) return null;
	if (trimmed.length > MAX_DESCRIPTION_LENGTH) {
		throw new ValidationError(`Description must be ${MAX_DESCRIPTION_LENGTH} characters or fewer`);
	}
	return trimmed;
}

function ownedRow(userId: string, playlistId: string): MusicPlaylistRecord {
	const row = db
		.select()
		.from(musicPlaylists)
		.where(and(eq(musicPlaylists.id, playlistId), eq(musicPlaylists.ownerUserId, userId)))
		.get();
	if (!row) throw new NotFoundError('Playlist', playlistId);
	return row;
}

function existingTrackIds(ids: string[]): Set<string> {
	const unique = [...new Set(ids)].filter(Boolean);
	if (unique.length === 0) return new Set();
	return new Set(
		db
			.select({ id: tracks.id })
			.from(tracks)
			.where(inArray(tracks.id, unique))
			.all()
			.map((row) => row.id)
	);
}

function itemRows(
	playlistId: string
): Array<{ trackId: string; position: number; addedAt: string }> {
	return db
		.select({
			trackId: musicPlaylistItems.trackId,
			position: musicPlaylistItems.position,
			addedAt: musicPlaylistItems.addedAt
		})
		.from(musicPlaylistItems)
		.where(eq(musicPlaylistItems.playlistId, playlistId))
		.orderBy(asc(musicPlaylistItems.position))
		.all();
}

function coverUrlFor(albumId: string | null): string | null {
	return albumId ? `/api/music/albums/${albumId}/cover` : null;
}

function orderedItemViews(
	row: MusicPlaylistRecord,
	userId: string,
	rule: PlaylistRule | null
): MusicPlaylistItemView[] {
	if (rule) {
		return evaluatePlaylistRule(userId, rule).map((card, index) => ({
			...card,
			position: index,
			addedAt: row.updatedAt
		}));
	}
	const items = itemRows(row.id);
	const cards = listTrackCardsByIds(items.map((item) => item.trackId));
	const byId = new Map(cards.map((card) => [card.id, card]));
	const ordered: MusicPlaylistItemView[] = [];
	for (const item of items) {
		const card = byId.get(item.trackId);
		if (!card) continue;
		ordered.push({ ...card, position: ordered.length, addedAt: item.addedAt });
	}
	return ordered;
}

function toSummary(row: MusicPlaylistRecord, userId: string): MusicPlaylistSummary {
	const rule = storedRule(row);
	const ordered = orderedItemViews(row, userId, rule);
	const albumId = row.coverAlbumId ?? ordered[0]?.albumId ?? null;
	return {
		id: row.id,
		name: row.name,
		description: row.description,
		visibility: row.visibility,
		smart: rule !== null,
		trackCount: ordered.length,
		duration: ordered.reduce((sum, item) => sum + (item.duration ?? 0), 0),
		updatedAt: row.updatedAt,
		coverUrl: albumId ? coverUrlFor(albumId) : null
	};
}

function toDetail(row: MusicPlaylistRecord, userId: string): MusicPlaylistDetail {
	const rule = storedRule(row);
	const ordered = orderedItemViews(row, userId, rule);
	const albumId = row.coverAlbumId ?? ordered[0]?.albumId ?? null;
	return {
		id: row.id,
		name: row.name,
		description: row.description,
		visibility: row.visibility,
		smart: rule !== null,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
		rule,
		trackCount: ordered.length,
		duration: ordered.reduce((sum, item) => sum + (item.duration ?? 0), 0),
		coverUrl: albumId ? coverUrlFor(albumId) : null,
		items: ordered
	};
}

/** Rewrite a playlist's items from an ordered track id list (deduped, contiguous). */
function writeItems(
	playlistId: string,
	orderedTrackIds: string[],
	addedBy: string,
	existing?: Array<{ trackId: string; addedAt: string; addedBy: string | null }>
): number {
	const previous = new Map(
		(existing ?? itemRows(playlistId).map((row) => ({ ...row, addedBy }))).map((row) => [
			row.trackId,
			row
		])
	);
	const now = new Date().toISOString();
	const seen = new Set<string>();
	const rows: Array<{
		playlistId: string;
		position: number;
		trackId: string;
		addedBy: string;
		addedAt: string;
	}> = [];
	for (const trackId of orderedTrackIds) {
		if (seen.has(trackId) || rows.length >= MAX_PLAYLIST_ITEMS) continue;
		seen.add(trackId);
		rows.push({
			playlistId,
			position: rows.length,
			trackId,
			addedBy: previous.get(trackId)?.addedBy ?? addedBy,
			addedAt: previous.get(trackId)?.addedAt ?? now
		});
	}
	db.transaction((tx) => {
		tx.delete(musicPlaylistItems).where(eq(musicPlaylistItems.playlistId, playlistId)).run();
		if (rows.length > 0) tx.insert(musicPlaylistItems).values(rows).run();
	});
	return rows.length;
}

function touch(playlistId: string, coverAlbumId: string | null): void {
	db.update(musicPlaylists)
		.set({
			updatedAt: new Date().toISOString(),
			...(coverAlbumId ? { coverAlbumId } : {})
		})
		.where(eq(musicPlaylists.id, playlistId))
		.run();
}

function assertStatic(row: MusicPlaylistRecord): void {
	if (row.ruleJson) {
		throw new ValidationError('Smart playlists follow their rules; edit the rule instead');
	}
}

export function listPlaylists(userId: string): MusicPlaylistSummary[] {
	return db
		.select()
		.from(musicPlaylists)
		.where(eq(musicPlaylists.ownerUserId, userId))
		.orderBy(desc(musicPlaylists.updatedAt))
		.all()
		.map((row) => toSummary(row, userId));
}

export function getPlaylist(userId: string, playlistId: string): MusicPlaylistDetail {
	return toDetail(ownedRow(userId, playlistId), userId);
}

export function createPlaylist(
	userId: string,
	input: { name: string; description?: string | null; trackIds?: string[]; rule?: unknown }
): MusicPlaylistDetail {
	const name = trimmedName(input.name);
	const description = cleanDescription(input.description);
	const now = new Date().toISOString();
	const id = randomUUID();

	if (input.rule !== undefined && input.rule !== null) {
		const rule = normalizeRule(input.rule);
		db.insert(musicPlaylists)
			.values({
				id,
				ownerUserId: userId,
				name,
				description,
				visibility: 'private',
				ruleJson: JSON.stringify(rule),
				createdAt: now,
				updatedAt: now
			})
			.run();
		return getPlaylist(userId, id);
	}

	const requested = Array.isArray(input.trackIds)
		? input.trackIds.slice(0, MAX_PLAYLIST_ITEMS)
		: [];
	const valid = existingTrackIds(requested);
	const ordered = requested.filter((id) => valid.has(id));
	const cards = listTrackCardsByIds(ordered);

	db.transaction((tx) => {
		tx.insert(musicPlaylists)
			.values({
				id,
				ownerUserId: userId,
				name,
				description,
				visibility: 'private',
				coverAlbumId: cards[0]?.albumId ?? null,
				createdAt: now,
				updatedAt: now
			})
			.run();
	});
	writeItems(id, ordered, userId);
	return getPlaylist(userId, id);
}

export function updatePlaylist(
	userId: string,
	playlistId: string,
	patch: { name?: string; description?: string | null; rule?: unknown }
): MusicPlaylistDetail {
	ownedRow(userId, playlistId);
	const update: {
		name?: string;
		description?: string | null;
		ruleJson?: string;
		updatedAt: string;
	} = {
		updatedAt: new Date().toISOString()
	};
	if (patch.name !== undefined) update.name = trimmedName(patch.name);
	if (patch.description !== undefined) update.description = cleanDescription(patch.description);
	if (patch.rule !== undefined) update.ruleJson = JSON.stringify(normalizeRule(patch.rule));
	db.update(musicPlaylists).set(update).where(eq(musicPlaylists.id, playlistId)).run();
	return getPlaylist(userId, playlistId);
}

export function deletePlaylist(userId: string, playlistId: string): void {
	ownedRow(userId, playlistId);
	db.delete(musicPlaylists).where(eq(musicPlaylists.id, playlistId)).run();
}

/** Append tracks; existing and unknown ids are skipped. Static playlists only. */
export function addPlaylistItems(
	userId: string,
	playlistId: string,
	trackIds: string[]
): MusicPlaylistDetail {
	assertStatic(ownedRow(userId, playlistId));
	if (!Array.isArray(trackIds)) throw new ValidationError('trackIds must be an array');
	const current = itemRows(playlistId);
	const present = new Set(current.map((row) => row.trackId));
	const candidates = trackIds.filter((id): id is string => typeof id === 'string' && id.length > 0);
	const valid = existingTrackIds(candidates);
	const toAdd = [...new Set(candidates)].filter((id) => valid.has(id) && !present.has(id));
	const ordered = [
		...current.map((row) => row.trackId),
		...toAdd.slice(0, MAX_PLAYLIST_ITEMS - current.length)
	];
	writeItems(
		playlistId,
		ordered,
		userId,
		current.map((row) => ({ ...row, addedBy: null }))
	);
	touch(playlistId, listTrackCardsByIds(ordered)[0]?.albumId ?? null);
	return getPlaylist(userId, playlistId);
}

/** Put the playlist's existing tracks in the given order (unknown ids ignored). */
export function reorderPlaylistItems(
	userId: string,
	playlistId: string,
	orderedTrackIds: string[]
): MusicPlaylistDetail {
	assertStatic(ownedRow(userId, playlistId));
	if (!Array.isArray(orderedTrackIds)) throw new ValidationError('trackIds must be an array');
	const current = itemRows(playlistId);
	const present = new Set(current.map((row) => row.trackId));
	const next: string[] = [];
	const seen = new Set<string>();
	for (const id of orderedTrackIds) {
		if (typeof id === 'string' && present.has(id) && !seen.has(id)) {
			seen.add(id);
			next.push(id);
		}
	}
	for (const row of current) {
		if (!seen.has(row.trackId)) next.push(row.trackId);
	}
	writeItems(playlistId, next, userId);
	touch(playlistId, null);
	return getPlaylist(userId, playlistId);
}

/** Remove one item by position or by track id (all occurrences of that id). */
export function removePlaylistItem(
	userId: string,
	playlistId: string,
	target: { position?: number; trackId?: string }
): MusicPlaylistDetail {
	assertStatic(ownedRow(userId, playlistId));
	const current = itemRows(playlistId);
	let next: string[];
	if (typeof target.position === 'number') {
		const position = Math.trunc(target.position);
		if (!Number.isFinite(position) || position < 0 || position >= current.length) {
			throw new ValidationError('No playlist item at that position');
		}
		next = current.filter((row) => row.position !== position).map((row) => row.trackId);
	} else if (typeof target.trackId === 'string' && target.trackId) {
		next = current.filter((row) => row.trackId !== target.trackId).map((row) => row.trackId);
		if (next.length === current.length) throw new ValidationError('Track is not in this playlist');
	} else {
		throw new ValidationError('Provide position or trackId');
	}
	writeItems(playlistId, next, userId);
	touch(playlistId, listTrackCardsByIds(next)[0]?.albumId ?? null);
	return getPlaylist(userId, playlistId);
}

/** Playlist contents as queue entries; throws NotFoundError for another owner. */
export function getPlaylistCards(
	userId: string,
	playlistId: string
): {
	name: string;
	entries: MusicTrackCard[];
} {
	const row = ownedRow(userId, playlistId);
	const rule = storedRule(row);
	const entries = rule
		? evaluatePlaylistRule(userId, rule)
		: listTrackCardsByIds(itemRows(playlistId).map((item) => item.trackId));
	return { name: row.name, entries };
}
