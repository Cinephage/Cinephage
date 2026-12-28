/**
 * Smart playlist rules: the definition behind a rule-bearing playlist.
 *
 * A rule is a small, validated filter over the user's own playable library:
 * field/op/value conditions joined by all/any, a sort and a limit. The
 * playlist's items are computed on every read (see `evaluatePlaylistRule`), so
 * a smart playlist grows with the library and with what the user plays. The
 * stored JSON is the single definition; nothing is materialized.
 */
import { and, eq, isNotNull, or } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { albums, artists, mediaItems, musicPlayState, tracks } from '#lib/server/db/schema.js';
import { ValidationError } from '#lib/errors/index.js';
import { mapTrackCard, type MusicTrackCard } from './track-cards.js';

export const RULE_FIELDS = [
	'genre',
	'artist',
	'title',
	'year',
	'added',
	'played',
	'playCount'
] as const;
export const RULE_OPS = ['contains', 'is', 'gte', 'lte', 'within'] as const;
export const RULE_MATCHES = ['all', 'any'] as const;
export const RULE_SORTS = ['title', 'artist', 'year-desc', 'recent', 'plays', 'random'] as const;

export type RuleField = (typeof RULE_FIELDS)[number];
export type RuleOp = (typeof RULE_OPS)[number];
export type RuleMatch = (typeof RULE_MATCHES)[number];
export type RuleSort = (typeof RULE_SORTS)[number];

export interface PlaylistRuleCondition {
	field: RuleField;
	op: RuleOp;
	value: string | number | boolean;
}

export interface PlaylistRule {
	match: RuleMatch;
	conditions: PlaylistRuleCondition[];
	sort: RuleSort;
	limit: number;
}

export const MAX_RULE_CONDITIONS = 8;
export const DEFAULT_RULE_LIMIT = 100;
export const MAX_RULE_LIMIT = 500;

/** Which operators a field accepts; each field is typed on purpose. */
const ALLOWED_OPS: Record<RuleField, RuleOp[]> = {
	genre: ['contains'],
	artist: ['contains'],
	title: ['contains'],
	year: ['is', 'gte', 'lte'],
	added: ['within'],
	played: ['is'],
	playCount: ['gte', 'lte']
};

function isField(value: unknown): value is RuleField {
	return typeof value === 'string' && (RULE_FIELDS as readonly string[]).includes(value);
}

function isOp(value: unknown): value is RuleOp {
	return typeof value === 'string' && (RULE_OPS as readonly string[]).includes(value);
}

function cleanValue(field: RuleField, op: RuleOp, raw: unknown): string | number | boolean {
	if (field === 'played') {
		if (typeof raw !== 'boolean') {
			throw new ValidationError('Condition value for played must be true or false');
		}
		return raw;
	}
	if (field === 'year' || field === 'playCount' || field === 'added') {
		const numeric = typeof raw === 'number' ? raw : Number(raw);
		if (typeof raw === 'boolean' || raw === '' || raw === null || !Number.isFinite(numeric)) {
			throw new ValidationError(`Condition value for ${field} must be a number`);
		}
		if (field === 'year' && op !== 'is' && (numeric < 1800 || numeric > 2200)) {
			throw new ValidationError('Year must be between 1800 and 2200');
		}
		if (
			field === 'year' &&
			op === 'is' &&
			(!Number.isInteger(numeric) || numeric < 1800 || numeric > 2200)
		) {
			throw new ValidationError('Year must be between 1800 and 2200');
		}
		if (field === 'playCount' && (numeric < 0 || numeric > 1_000_000)) {
			throw new ValidationError('Play count must be between 0 and 1000000');
		}
		if (field === 'added' && (!Number.isInteger(numeric) || numeric < 1 || numeric > 3650)) {
			throw new ValidationError('Days must be a whole number between 1 and 3650');
		}
		return Math.trunc(numeric);
	}
	if (typeof raw !== 'string')
		throw new ValidationError(`Condition value for ${field} must be text`);
	const text = raw.trim();
	if (!text) throw new ValidationError(`Condition value for ${field} is required`);
	if (text.length > 200)
		throw new ValidationError('Condition value must be 200 characters or fewer');
	return text;
}

/** Validate a rule payload; throws ValidationError with a readable message. */
export function normalizeRule(input: unknown): PlaylistRule {
	if (!input || typeof input !== 'object') throw new ValidationError('Rule must be an object');
	const record = input as Record<string, unknown>;
	const match = record.match === 'any' ? 'any' : 'all';
	if (record.match !== undefined && record.match !== 'all' && record.match !== 'any') {
		throw new ValidationError('Rule match must be all or any');
	}
	if (!Array.isArray(record.conditions) || record.conditions.length === 0) {
		throw new ValidationError('A smart playlist needs at least one condition');
	}
	if (record.conditions.length > MAX_RULE_CONDITIONS) {
		throw new ValidationError(`A rule can hold at most ${MAX_RULE_CONDITIONS} conditions`);
	}
	const conditions: PlaylistRuleCondition[] = record.conditions.map((raw, index) => {
		if (!raw || typeof raw !== 'object')
			throw new ValidationError(`Condition ${index + 1} is invalid`);
		const condition = raw as Record<string, unknown>;
		if (!isField(condition.field)) {
			throw new ValidationError(`Condition ${index + 1} has an unknown field`);
		}
		if (!isOp(condition.op))
			throw new ValidationError(`Condition ${index + 1} has an unknown operator`);
		if (!ALLOWED_OPS[condition.field].includes(condition.op)) {
			throw new ValidationError(
				`Operator ${condition.op} does not apply to ${condition.field} (allowed: ${ALLOWED_OPS[condition.field].join(', ')})`
			);
		}
		return {
			field: condition.field,
			op: condition.op,
			value: cleanValue(condition.field, condition.op, condition.value)
		};
	});
	const sort: RuleSort = (RULE_SORTS as readonly string[]).includes(String(record.sort))
		? (record.sort as RuleSort)
		: 'title';
	const rawLimit = record.limit === undefined ? DEFAULT_RULE_LIMIT : Number(record.limit);
	if (!Number.isFinite(rawLimit)) throw new ValidationError('Limit must be a number');
	const limit = Math.max(1, Math.min(MAX_RULE_LIMIT, Math.trunc(rawLimit)));
	return { match, conditions, sort, limit };
}

export interface RuleRow {
	card: MusicTrackCard;
	genres: string[];
	/** Album added date as stored (ISO text), or null. */
	added: string | null;
	playCount: number;
}

function normaliseText(value: string): string {
	return value.trim().toLowerCase();
}

export function conditionMatches(
	condition: PlaylistRuleCondition,
	row: RuleRow,
	nowMs: number
): boolean {
	const value = condition.value;
	switch (condition.field) {
		case 'genre': {
			if (typeof value !== 'string') return false;
			const needle = normaliseText(value);
			return row.genres.some((genre) => normaliseText(genre).includes(needle));
		}
		case 'artist': {
			if (typeof value !== 'string') return false;
			return normaliseText(row.card.artistName).includes(normaliseText(value));
		}
		case 'title': {
			if (typeof value !== 'string') return false;
			return normaliseText(row.card.title).includes(normaliseText(value));
		}
		case 'year': {
			if (typeof value !== 'number' || row.card.year === null) return false;
			if (condition.op === 'is') return row.card.year === value;
			if (condition.op === 'gte') return row.card.year >= value;
			if (condition.op === 'lte') return row.card.year <= value;
			return false;
		}
		case 'added': {
			if (typeof value !== 'number' || !row.added) return false;
			const addedMs = Date.parse(row.added);
			if (!Number.isFinite(addedMs)) return false;
			return nowMs - addedMs <= value * 24 * 60 * 60 * 1000;
		}
		case 'played': {
			if (typeof value !== 'boolean') return false;
			return value ? row.playCount > 0 : row.playCount === 0;
		}
		case 'playCount': {
			if (typeof value !== 'number') return false;
			if (condition.op === 'gte') return row.playCount >= value;
			if (condition.op === 'lte') return row.playCount <= value;
			return false;
		}
		default:
			return false;
	}
}

export function matchesRule(rule: PlaylistRule, row: RuleRow, nowMs: number): boolean {
	if (rule.conditions.length === 0) return false;
	const results = rule.conditions.map((condition) => conditionMatches(condition, row, nowMs));
	return rule.match === 'any' ? results.some(Boolean) : results.every(Boolean);
}

/** Filter, sort and limit rows for a rule; pure except for the random sort. */
export function applyRuleToRows(
	rows: RuleRow[],
	rule: PlaylistRule,
	nowMs: number,
	random: () => number = Math.random
): MusicTrackCard[] {
	const matched = rows.filter((row) => matchesRule(rule, row, nowMs)).map((row) => ({ ...row }));
	switch (rule.sort) {
		case 'artist':
			matched.sort(
				(a, b) =>
					a.card.artistName.localeCompare(b.card.artistName) ||
					a.card.albumTitle.localeCompare(b.card.albumTitle) ||
					(a.card.position ?? 0) - (b.card.position ?? 0)
			);
			break;
		case 'year-desc':
			matched.sort(
				(a, b) =>
					(b.card.year ?? 0) - (a.card.year ?? 0) ||
					a.card.artistName.localeCompare(b.card.artistName) ||
					a.card.title.localeCompare(b.card.title)
			);
			break;
		case 'recent':
			matched.sort(
				(a, b) =>
					Date.parse(b.added ?? '') - Date.parse(a.added ?? '') ||
					a.card.title.localeCompare(b.card.title)
			);
			break;
		case 'plays':
			matched.sort((a, b) => b.playCount - a.playCount || a.card.title.localeCompare(b.card.title));
			break;
		case 'random': {
			for (let i = matched.length - 1; i > 0; i -= 1) {
				const j = Math.floor(random() * (i + 1));
				[matched[i], matched[j]] = [matched[j], matched[i]];
			}
			break;
		}
		default:
			matched.sort(
				(a, b) =>
					a.card.title.localeCompare(b.card.title) ||
					a.card.artistName.localeCompare(b.card.artistName)
			);
	}
	return matched.slice(0, rule.limit).map((row) => row.card);
}

function loadRuleRows(userId: string): RuleRow[] {
	const rows = db
		.select({
			id: tracks.id,
			title: tracks.title,
			artistId: artists.id,
			artistName: artists.name,
			albumId: albums.id,
			albumTitle: albums.title,
			year: albums.year,
			duration: tracks.duration,
			discNumber: tracks.discNumber,
			trackNumber: tracks.trackNumber,
			position: tracks.position,
			hasFile: tracks.hasFile,
			streamSource: albums.streamSource,
			coverPath: albums.coverPath,
			releaseMbid: albums.releaseMbid,
			providerRefs: mediaItems.providerRefs,
			genres: albums.genres,
			added: albums.added,
			playCount: musicPlayState.playCount
		})
		.from(tracks)
		.innerJoin(albums, eq(tracks.albumId, albums.id))
		.innerJoin(artists, eq(albums.artistId, artists.id))
		.innerJoin(mediaItems, eq(mediaItems.id, albums.mediaItemId))
		.leftJoin(
			musicPlayState,
			and(eq(musicPlayState.trackId, tracks.id), eq(musicPlayState.userId, userId))
		)
		.where(or(eq(tracks.hasFile, true), isNotNull(albums.streamSource)))
		.all();
	return rows.map((row) => ({
		card: mapTrackCard(row),
		genres: row.genres ?? [],
		added: row.added ?? null,
		playCount: row.playCount ?? 0
	}));
}

/** Evaluate a rule against the user's playable library, right now. */
export function evaluatePlaylistRule(userId: string, rule: PlaylistRule): MusicTrackCard[] {
	return applyRuleToRows(loadRuleRows(userId), rule, Date.now());
}
