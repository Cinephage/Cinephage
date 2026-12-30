import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SubtitleProviderConfig } from '../../types';
import { parseReleaseEpisode, parseTitleLink, Subf2mProvider } from './Subf2mProvider.js';

describe('parseReleaseEpisode', () => {
	it('reads the SxxEyy form', () => {
		expect(parseReleaseEpisode('Dexter.S04E02.720p.BluRay.x264-REWARD')).toEqual({
			season: 4,
			episode: 2
		});
	});

	it('reads the episode number of an anime release', () => {
		expect(
			parseReleaseEpisode('[Crunchyroll] Dragon Quest: The Adventure of Dai (2020) - 38')
		).toEqual({ season: undefined, episode: 38 });
		expect(parseReleaseEpisode('[SubsPlease] Frieren - 05v2 (1080p) [A1B2C3D4].mkv')).toEqual({
			season: undefined,
			episode: 5
		});
	});

	it('keeps a season pack without an episode number', () => {
		expect(parseReleaseEpisode('Dexter Season 4 Complete 720p BluRay')).toEqual({
			season: 4,
			episode: undefined
		});
	});

	it('does not take a year or a resolution for an episode number', () => {
		expect(parseReleaseEpisode('Dragon Quest - 2020 - WEB 1080p')).toEqual({
			season: undefined,
			episode: undefined
		});
		expect(parseReleaseEpisode('Dragon Quest Dai no Daibouken (2020) WEB 1080p')).toEqual({
			season: undefined,
			episode: undefined
		});
	});
});

describe('parseTitleLink', () => {
	it('reads the season as a number or as a word', () => {
		expect(parseTitleLink('Abbott Elementary - Season 6  (2021)')).toEqual({
			title: 'abbott elementary',
			season: 6
		});
		expect(parseTitleLink('The Office (US Version) - Eighth Season  (2011)')).toEqual({
			title: 'the office',
			season: 8
		});
	});

	// Links as the site writes them
	it.each([
		['Law & Order: Special Victims Unit (SVU) - Twenty-Fifth Season  (2024)', 25],
		['Doctor Who (Classic) - Twenty-First Season  (1984)', 21],
		["Grey's Anatomy Nineteenth Season  (2022)", 19],
		['Show - Thirtieth Season  (2020)', 30]
	])('reads the season of "%s"', (text, season) => {
		expect(parseTitleLink(text).season).toBe(season);
		expect(parseTitleLink(text).title).not.toContain('season');
	});

	it('keeps words before "Season" that are no number in the title', () => {
		expect(parseTitleLink('Shingeki no Kyojin: The Final Season  (2020)')).toEqual({
			title: 'shingeki no kyojin the final season',
			season: undefined
		});
	});

	it('leaves the season out when the link names none', () => {
		expect(parseTitleLink('Dark Horse (Voksne Mennesker)  (2005)')).toEqual({
			title: 'dark horse',
			season: undefined
		});
	});
});

describe('Subf2mProvider.search', () => {
	afterEach(() => vi.restoreAllMocks());

	// The links of real searches on subf2m.co, in the order of the site.
	const searchPage = (links: [string, string][]) =>
		links
			.map(([slug, text]) => `<div class="title"><a href="/subtitles/${slug}">${text}</a></div>`)
			.join('');
	const abbott = searchPage([
		['abbott-elementary-season-4', 'Abbott Elementary - Season 4  (2021)'],
		['abbott-elementary-second-season', 'Abbott Elementary - Second Season  (2022)'],
		['abbott-elementary-season-6', 'Abbott Elementary - Season 6  (2021)']
	]);

	/** Runs an episode search and returns the title pages it opened. */
	async function pagesOpened(html: string, seriesTitle: string, season: number) {
		const opened: string[] = [];
		const provider = new Subf2mProvider({
			id: 'subf2m',
			name: 'Subf2m',
			implementation: 'subf2m'
		} as SubtitleProviderConfig);
		vi.spyOn(
			provider as unknown as { fetchWithTimeout(url: string): Promise<Response> },
			'fetchWithTimeout'
		).mockImplementation(async (url) => {
			if (url.includes('searchbytitle')) return new Response(html);
			opened.push(new URL(url).pathname);
			return new Response('');
		});
		await provider.search({ title: 'Episode', seriesTitle, season, episode: 8, languages: ['en'] });
		return opened;
	}

	it('opens the page of the season it looks for', async () => {
		expect(await pagesOpened(abbott, 'Abbott Elementary', 6)).toEqual([
			'/subtitles/abbott-elementary-season-6/english'
		]);
		expect(await pagesOpened(abbott, 'Abbott Elementary (2021)', 2)).toEqual([
			'/subtitles/abbott-elementary-second-season/english'
		]);
	});

	it('finds nothing rather than another season', async () => {
		expect(await pagesOpened(abbott, 'Abbott Elementary', 5)).toEqual([]);
	});

	it('does not take another show or a film for the show', async () => {
		const dark = searchPage([
			['dark-winds-second-season', 'Dark Winds - Second Season  (2023)'],
			['dark', 'Dark  (2005)']
		]);
		expect(await pagesOpened(dark, 'Dark', 2)).toEqual([]);
	});
});
