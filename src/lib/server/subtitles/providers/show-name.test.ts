import { describe, expect, it } from 'vitest';
import type { SubtitleSearchCriteria } from '../types';
import { findShowByName, parseShowName, showTitles } from './show-name';

const criteria = (series: Partial<SubtitleSearchCriteria>): SubtitleSearchCriteria => ({
	title: 'Pilot',
	languages: ['en'],
	season: 1,
	episode: 1,
	...series
});

describe('parseShowName', () => {
	it('compares names without case, accents and punctuation', () => {
		expect(parseShowName("Marvel's Agents of S.H.I.E.L.D.").base).toBe(
			'marvels agents of s h i e l d'
		);
		expect(parseShowName('Élite')).toEqual({ base: 'elite', suffix: undefined });
		expect(parseShowName('Law & Order')).toEqual(parseShowName('Law and Order'));
	});

	it('keeps the suffix apart', () => {
		expect(parseShowName('The Office (US)')).toEqual({ base: 'the office', suffix: 'us' });
	});
});

describe('showTitles', () => {
	it('gives the title of the library first, then the original one', () => {
		const titles = showTitles(
			criteria({ seriesTitle: 'Ça : Bienvenue à Derry', originalTitle: 'IT: Welcome to Derry' })
		);
		expect(titles).toEqual(['Ça : Bienvenue à Derry', 'IT: Welcome to Derry']);
	});

	it('leaves out what the sites cannot know, and what is there twice', () => {
		expect(showTitles(criteria({ seriesTitle: 'Dark', originalTitle: 'DARK' }))).toEqual(['Dark']);
		expect(
			showTitles(criteria({ seriesTitle: 'Squid Game', originalTitle: '오징어 게임' }))
		).toEqual(['Squid Game']);
	});
});

describe('findShowByName', () => {
	it('takes only the wanted series', () => {
		const wanted = criteria({ seriesTitle: 'Legends', year: 2026 });
		expect(findShowByName(['Beast Legends'], wanted)).toBe(-1);
		expect(findShowByName(['Beast Legends', 'Legends'], wanted)).toBe(1);
	});

	it('takes the original title too', () => {
		const wanted = criteria({ seriesTitle: 'Dix pour cent', originalTitle: 'Call My Agent!' });
		expect(findShowByName(['Call My Agent'], wanted)).toBe(0);
	});

	it('tells remakes apart by their year', () => {
		const names = ['Battlestar Galactica (1978)', 'Battlestar Galactica (2004)'];
		const wanted = { seriesTitle: 'Battlestar Galactica' };
		expect(findShowByName(names, criteria({ ...wanted, year: 2004 }))).toBe(1);
		// The sites and TMDB disagree by a year at times.
		expect(findShowByName(names, criteria({ ...wanted, year: 2005 }))).toBe(1);
		expect(findShowByName(names, criteria({ ...wanted, year: 2020 }))).toBe(-1);
	});

	it('takes none when it cannot tell which', () => {
		const wanted = criteria({ seriesTitle: 'Shameless', year: 2011 });
		expect(findShowByName(['Shameless (UK)', 'Shameless (US)'], wanted)).toBe(-1);
	});
});
