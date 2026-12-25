import { describe, it, expect } from 'vitest';
import {
	applyRuleToRows,
	matchesRule,
	normalizeRule,
	type PlaylistRule,
	type RuleRow
} from './playlist-rules.js';
import type { MusicTrackCard } from './track-cards.js';

function card(id: string, extras: Partial<MusicTrackCard> = {}): MusicTrackCard {
	return {
		id,
		title: `title-${id}`,
		artistId: 'artist-1',
		artistName: 'Artist',
		albumId: `album-${id}`,
		albumTitle: `album-${id}`,
		year: 2020,
		duration: 200,
		discNumber: 1,
		trackNumber: 1,
		position: 1,
		hasFile: true,
		streamSource: null,
		coverUrl: null,
		...extras
	};
}

function row(
	id: string,
	overrides: Partial<RuleRow> = {},
	cardExtras: Partial<MusicTrackCard> = {}
): RuleRow {
	return {
		card: card(id, cardExtras),
		genres: [],
		added: null,
		playCount: 0,
		...overrides
	};
}

const NOW = Date.parse('2026-12-25T12:00:00.000Z');

function rule(extras: Partial<PlaylistRule>): PlaylistRule {
	return {
		match: 'all',
		conditions: [{ field: 'genre', op: 'contains', value: 'rock' }],
		sort: 'title',
		limit: 100,
		...extras
	};
}

describe('normalizeRule', () => {
	it('accepts a well formed rule and fills defaults', () => {
		const normalised = normalizeRule({
			conditions: [{ field: 'artist', op: 'contains', value: ' Daft Punk ' }]
		});
		expect(normalised).toEqual({
			match: 'all',
			conditions: [{ field: 'artist', op: 'contains', value: 'Daft Punk' }],
			sort: 'title',
			limit: 100
		});
	});

	it('clamps limit and truncates numbers', () => {
		expect(
			normalizeRule({ conditions: [{ field: 'year', op: 'gte', value: '1990' }], limit: 9999 })
				.limit
		).toBe(500);
		expect(
			normalizeRule({ conditions: [{ field: 'year', op: 'gte', value: '1990' }], limit: 0 }).limit
		).toBe(1);
		expect(
			normalizeRule({ conditions: [{ field: 'year', op: 'gte', value: '1990' }], limit: '12.9' })
				.limit
		).toBe(12);
	});

	it('rejects malformed rules with readable messages', () => {
		expect(() => normalizeRule(null)).toThrow(/must be an object/i);
		expect(() => normalizeRule({ conditions: [] })).toThrow(/at least one condition/i);
		expect(() =>
			normalizeRule({
				conditions: Array.from({ length: 9 }, () => ({
					field: 'artist',
					op: 'contains',
					value: 'x'
				}))
			})
		).toThrow(/at most 8/i);
		expect(() =>
			normalizeRule({
				match: 'some',
				conditions: [{ field: 'artist', op: 'contains', value: 'x' }]
			})
		).toThrow(/all or any/i);
		expect(() =>
			normalizeRule({ conditions: [{ field: 'mood', op: 'contains', value: 'x' }] })
		).toThrow(/unknown field/i);
		expect(() => normalizeRule({ conditions: [{ field: 'genre', op: 'gte', value: 5 }] })).toThrow(
			/does not apply/i
		);
		expect(() =>
			normalizeRule({ conditions: [{ field: 'artist', op: 'contains', value: '   ' }] })
		).toThrow(/is required/i);
		expect(() =>
			normalizeRule({ conditions: [{ field: 'year', op: 'gte', value: 1700 }] })
		).toThrow(/1800 and 2200/i);
		expect(() =>
			normalizeRule({ conditions: [{ field: 'added', op: 'within', value: 0 }] })
		).toThrow(/between 1 and 3650/i);
		expect(() =>
			normalizeRule({ conditions: [{ field: 'played', op: 'is', value: 'yes' }] })
		).toThrow(/true or false/i);
		expect(() =>
			normalizeRule({
				conditions: [{ field: 'artist', op: 'contains', value: 'x' }],
				limit: 'many'
			})
		).toThrow(/Limit/i);
	});
});

describe('condition matching', () => {
	it('matches genres case-insensitively as a substring', () => {
		const rows = [row('a', { genres: ['Indie Rock', 'Pop'] }), row('b', { genres: ['Jazz'] })];
		expect(applyRuleToRows(rows, rule({}), NOW).map((c) => c.id)).toEqual(['a']);
	});

	it('matches artist and title substrings ignoring case', () => {
		const rows = [
			row('a', {}, { artistName: 'Daft Punk' }),
			row('b', {}, { artistName: 'Nina Simone' }),
			row('c', {}, { title: 'Around the World' })
		];
		expect(
			applyRuleToRows(
				rows,
				rule({ conditions: [{ field: 'artist', op: 'contains', value: 'punk' }] }),
				NOW
			).map((c) => c.id)
		).toEqual(['a']);
		expect(
			applyRuleToRows(
				rows,
				rule({ conditions: [{ field: 'title', op: 'contains', value: 'WORLD' }] }),
				NOW
			).map((c) => c.id)
		).toEqual(['c']);
	});

	it('compares year with is, gte and lte and skips unknown years', () => {
		const rows = [
			row('a', {}, { year: 1995 }),
			row('b', {}, { year: 2004 }),
			row('c', {}, { year: null })
		];
		expect(
			applyRuleToRows(
				rows,
				rule({ conditions: [{ field: 'year', op: 'is', value: 1995 }] }),
				NOW
			).map((c) => c.id)
		).toEqual(['a']);
		expect(
			applyRuleToRows(
				rows,
				rule({ conditions: [{ field: 'year', op: 'gte', value: 2000 }] }),
				NOW
			).map((c) => c.id)
		).toEqual(['b']);
		expect(
			applyRuleToRows(
				rows,
				rule({ conditions: [{ field: 'year', op: 'lte', value: 1995 }] }),
				NOW
			).map((c) => c.id)
		).toEqual(['a']);
	});

	it('matches recently added albums with within, and never rows without a date', () => {
		const rows = [
			row('fresh', { added: '2026-12-20T00:00:00.000Z' }),
			row('old', { added: '2026-10-01T00:00:00.000Z' }),
			row('undated', { added: null })
		];
		expect(
			applyRuleToRows(
				rows,
				rule({ conditions: [{ field: 'added', op: 'within', value: 10 }] }),
				NOW
			).map((c) => c.id)
		).toEqual(['fresh']);
	});

	it('matches played and unplayed tracks and play counts', () => {
		const rows = [
			row('new', { playCount: 0 }),
			row('once', { playCount: 1 }),
			row('often', { playCount: 5 })
		];
		expect(
			applyRuleToRows(
				rows,
				rule({ conditions: [{ field: 'played', op: 'is', value: true }] }),
				NOW
			).map((c) => c.id)
		).toEqual(['often', 'once']);
		expect(
			applyRuleToRows(
				rows,
				rule({ conditions: [{ field: 'played', op: 'is', value: false }] }),
				NOW
			).map((c) => c.id)
		).toEqual(['new']);
		expect(
			applyRuleToRows(
				rows,
				rule({ conditions: [{ field: 'playCount', op: 'gte', value: 2 }] }),
				NOW
			).map((c) => c.id)
		).toEqual(['often']);
		expect(
			applyRuleToRows(
				rows,
				rule({ conditions: [{ field: 'playCount', op: 'lte', value: 1 }] }),
				NOW
			).map((c) => c.id)
		).toEqual(['new', 'once']);
	});

	it('joins conditions with all and any', () => {
		const rows = [
			row('a', { genres: ['Rock'], playCount: 3 }),
			row('b', { genres: ['Rock'], playCount: 0 }),
			row('c', { genres: ['Jazz'], playCount: 3 }),
			row('d', { genres: ['Jazz'], playCount: 0 })
		];
		const conditions = [
			{ field: 'genre' as const, op: 'contains' as const, value: 'rock' },
			{ field: 'played' as const, op: 'is' as const, value: true }
		];
		expect(applyRuleToRows(rows, rule({ match: 'all', conditions }), NOW).map((c) => c.id)).toEqual(
			['a']
		);
		expect(applyRuleToRows(rows, rule({ match: 'any', conditions }), NOW).map((c) => c.id)).toEqual(
			['a', 'b', 'c']
		);
		const lonely = rule({ conditions: [{ field: 'genre', op: 'contains', value: 'metal' }] });
		expect(matchesRule(rule({ conditions: [] }), rows[0], NOW)).toBe(false);
		expect(applyRuleToRows(rows, lonely, NOW)).toEqual([]);
	});
});

describe('sorting and limit', () => {
	const rows = [
		row(
			'b',
			{ playCount: 2, added: '2026-12-01T00:00:00.000Z' },
			{ title: 'Bravo', artistName: 'Aza', year: 2001 }
		),
		row(
			'a',
			{ playCount: 5, added: '2026-12-24T00:00:00.000Z' },
			{ title: 'Alpha', artistName: 'Amy', year: 1999 }
		),
		row(
			'c',
			{ playCount: 0, added: '2026-11-01T00:00:00.000Z' },
			{ title: 'Charlie', artistName: 'Amy', year: 2010 }
		)
	];
	const base: PlaylistRule = {
		match: 'all',
		conditions: [{ field: 'title', op: 'contains', value: '' }],
		sort: 'title',
		limit: 100
	};
	const titles = (sort: PlaylistRule['sort'], limit = 100) =>
		applyRuleToRows(
			rows,
			{ ...base, conditions: [{ field: 'artist', op: 'contains', value: 'a' }], sort, limit },
			NOW
		).map((c) => c.title);

	it('sorts by title, artist, year, recent and plays', () => {
		expect(titles('title')).toEqual(['Alpha', 'Bravo', 'Charlie']);
		expect(titles('artist')).toEqual(['Alpha', 'Charlie', 'Bravo']);
		expect(titles('year-desc')).toEqual(['Charlie', 'Bravo', 'Alpha']);
		expect(titles('recent')).toEqual(['Alpha', 'Bravo', 'Charlie']);
		expect(titles('plays')).toEqual(['Alpha', 'Bravo', 'Charlie']);
	});

	it('applies the limit after sorting and shuffles deterministically for random', () => {
		expect(titles('title', 2)).toEqual(['Alpha', 'Bravo']);
		const random = applyRuleToRows(
			rows,
			{ ...base, conditions: [{ field: 'artist', op: 'contains', value: 'a' }], sort: 'random' },
			NOW,
			() => 0
		).map((c) => c.title);
		expect(random.sort()).toEqual(['Alpha', 'Bravo', 'Charlie']);
	});
});
