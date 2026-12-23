import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SubtitleSearchCriteria } from '../types';

const getTVShow = vi.hoisted(() => vi.fn());
vi.mock('#lib/server/tmdb.js', () => ({ tmdb: { getTVShow } }));

const { findShowByName, parseShowName, showTitles } = await import('./show-name');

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
	beforeEach(() => {
		getTVShow.mockReset().mockRejectedValue(new Error('TMDB is not set up'));
	});

	it('takes only the wanted series', async () => {
		const wanted = criteria({ seriesTitle: 'Legends', year: 2026 });
		expect(await findShowByName(['Beast Legends'], wanted)).toBe(-1);
		expect(await findShowByName(['Beast Legends', 'Legends'], wanted)).toBe(1);
	});

	it('takes the original title too', async () => {
		const wanted = criteria({ seriesTitle: 'Dix pour cent', originalTitle: 'Call My Agent!' });
		expect(await findShowByName(['Call My Agent'], wanted)).toBe(0);
	});

	it('tells remakes apart by their year', async () => {
		const names = ['Battlestar Galactica (1978)', 'Battlestar Galactica (2004)'];
		const wanted = { seriesTitle: 'Battlestar Galactica' };
		expect(await findShowByName(names, criteria({ ...wanted, year: 2004 }))).toBe(1);
		// The sites and TMDB disagree by a year at times.
		expect(await findShowByName(names, criteria({ ...wanted, year: 2005 }))).toBe(1);
		expect(await findShowByName(names, criteria({ ...wanted, year: 2020 }))).toBe(-1);
	});

	it('takes none when it cannot tell which', async () => {
		const wanted = criteria({ seriesTitle: 'Shameless', year: 2011 });
		expect(await findShowByName(['Shameless (UK)', 'Shameless (US)'], wanted)).toBe(-1);
	});

	it('tells series of the same name apart by their country', async () => {
		getTVShow.mockResolvedValue({ origin_country: ['US'] });
		const american = criteria({ seriesTitle: 'Ghosts', year: 2021, tmdbId: 1 });
		expect(await findShowByName(['Ghosts (UK)', 'Ghosts (US)'], american)).toBe(1);
		expect(await findShowByName(['Ghosts', 'Ghosts (US)'], american)).toBe(1);
		// The episode is not there yet: that of the other series is no replacement.
		expect(await findShowByName(['Ghosts (UK)'], american)).toBe(-1);

		getTVShow.mockResolvedValue({ origin_country: ['GB'] });
		const british = criteria({ seriesTitle: 'The Office', tmdbId: 2 });
		expect(await findShowByName(['The Office', 'The Office (US)'], british)).toBe(0);
		expect(await findShowByName(['The Office (UK)', 'The Office (US)'], british)).toBe(0);
	});

	it('takes the country from the title of the library when it is there', async () => {
		const wanted = criteria({ seriesTitle: 'Shameless (US)', tmdbId: 1 });
		expect(await findShowByName(['Shameless (UK)', 'Shameless (US)'], wanted)).toBe(1);
		expect(getTVShow).not.toHaveBeenCalled();
	});

	it('takes the only one there is when the country is not known', async () => {
		const wanted = criteria({ seriesTitle: 'Ghosts', tmdbId: 1 });
		expect(await findShowByName(['Ghosts (US)'], wanted)).toBe(0);
	});
});
