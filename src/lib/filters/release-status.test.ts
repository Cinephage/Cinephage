import { describe, expect, it } from 'vitest';
import * as m from '#lib/paraglide/messages.js';
import {
	RELEASE_STATUSES,
	matchesReleaseStatus,
	parseReleaseStatuses,
	releaseStatusQuery
} from './release-status.js';

const NOW = new Date('2026-06-15T12:00:00Z');

describe('the labels of the statuses', () => {
	// They are looked up by name, so nothing else notices a text that is gone.
	it.each(RELEASE_STATUSES)('has a text for $id', ({ labelKey }) => {
		expect(m).toHaveProperty(labelKey);
	});
});

describe('parseReleaseStatuses', () => {
	it('reads either separator and ignores unknown values', () => {
		expect(parseReleaseStatuses('digital|streaming')).toEqual(['digital', 'streaming']);
		expect(parseReleaseStatuses('theaters,bogus')).toEqual(['theaters']);
		expect(parseReleaseStatuses('bogus')).toEqual([]);
		expect(parseReleaseStatuses(null)).toEqual([]);
	});
});

describe('releaseStatusQuery', () => {
	it('adds nothing without a selection', () => {
		expect(releaseStatusQuery([], NOW)).toEqual({});
	});

	it('asks for past digital and streaming releases', () => {
		expect(releaseStatusQuery(['digital', 'streaming'], NOW)).toEqual({
			with_release_type: '4|6',
			'release_date.lte': '2026-06-15'
		});
	});

	it('bounds "in theaters" to the window before a title counts as released', () => {
		expect(releaseStatusQuery(['theaters'], NOW)).toEqual({
			with_release_type: '2|3',
			'release_date.gte': '2023-06-16',
			'release_date.lte': '2026-06-15'
		});
	});

	it('uses the widest window when statuses are combined', () => {
		expect(releaseStatusQuery(['digital', 'theaters'], NOW)).toEqual({
			with_release_type: '2|3|4',
			'release_date.lte': '2026-06-15'
		});
		expect(releaseStatusQuery(['theaters', 'upcoming'], NOW)).toEqual({
			with_release_type: '2|3|4|5|6',
			'release_date.gte': '2023-06-16'
		});
	});
});

describe('matchesReleaseStatus', () => {
	const inTheaters = { release_date: '2026-05-01' };
	const digital = { releaseDate: '2026-03-01', digitalReleaseDate: '2026-05-01' };
	const digitalSoon = { releaseDate: '2026-05-01', digitalReleaseDate: '2026-07-01' };
	const old = { releaseDate: '1990-01-01' };

	it('keeps every row without a selection', () => {
		expect(matchesReleaseStatus({}, [], NOW)).toBe(true);
	});

	it('matches the status the card shows', () => {
		expect(matchesReleaseStatus(inTheaters, ['theaters'], NOW)).toBe(true);
		expect(matchesReleaseStatus(digital, ['digital'], NOW)).toBe(true);
		expect(matchesReleaseStatus(digitalSoon, ['upcoming'], NOW)).toBe(true);
		expect(matchesReleaseStatus(old, ['released'], NOW)).toBe(true);
	});

	it('drops a movie that has left theaters for digital from "in theaters"', () => {
		expect(matchesReleaseStatus(digital, ['theaters'], NOW)).toBe(false);
	});

	it('drops a movie that is still theatrical from the home statuses', () => {
		const home = ['digital', 'streaming', 'physical'] as const;
		expect(matchesReleaseStatus(inTheaters, home, NOW)).toBe(false);
		expect(matchesReleaseStatus(digitalSoon, home, NOW)).toBe(false);
	});

	it('drops a movie with no dates at all', () => {
		expect(matchesReleaseStatus({}, ['upcoming'], NOW)).toBe(false);
	});
});
