import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SubtitleSearchCriteria } from '../../types';
import { Addic7edProvider } from './Addic7edProvider';

vi.mock('#lib/server/http/ssrf-protection.js', () => ({
	fetchWithTimeout: vi.fn(async (url: string, init?: RequestInit) => fetch(url, init)),
	resolveAndValidateUrl: vi.fn().mockResolvedValue({ safe: true }),
	UnsafeUrlError: class UnsafeUrlError extends Error {}
}));

const SITE = 'https://www.addic7ed.com';

interface Row {
	language: string;
	state?: string;
	links: string[];
	details?: string;
}

/** The parts of the page of an episode that count, as the site wrote them in 2026. */
const episodePage = (name: string, versions: { version: string; rows: Row[] }[]) => `
	<table class="tabel95"><tr><td><span class="titulo">
		${name} <small>Subtitle</small>
	</span></td></tr></table>
	<select><option value="8">French</option></select>
	${versions
		.map(
			({ version, rows }) => `
	<div id="container95m"><table class="tabel95"><tr><td>
	<table width="100%" border="0" align="center" class="tabel95">
	  <tr>
	    <td colspan="3" align="center" class="NewsTitle"><img src="/images/folder_page.png" />Version ${version}, Duration: 56.14 &nbsp;<img title="720/1080" src="/images/hdicon.png" /></td>
	    <td colspan="1"><a href="/index.php">New translation</a> uploaded by <a href='/user/703443'>anissina</a>  320 days ago</td>
	  </tr>
	  <tr><td colspan="4"></td><td class="newsDate" colspan="3">Season Finale || Duration : 56 min</td></tr>
	  ${rows
			.map(
				({ language, state = 'Completed', links, details = '' }) => `<tr>
		<td width="21%" class="language">${language}<a href="javascript:saveFavorite(198242,8,0)"><img title="Start following..." src="/images/icons/favorite.png" /></a>    
		</td>
		<td width="19%"><b>${state}
	    </b></td>
		<td colspan="3">${links.map((link) => `<a class="face-button" href="${link}"><div class="face-primary">Download</div></a>`).join('')}</td>
	  </tr>
	  <tr>
		<td colspan="2" class="newsDate"><img title="Corrected" src="/images/bullet_go.png" />${details}
	</td>
	  </tr>`
			)
			.join('')}
	</table></td></tr></table></div>`
		)
		.join('')}`;

const searchPage = (...episodes: [href: string, name: string][]) => `
	<b>${episodes.length} results found</b>
	<table class="tabel">${episodes
		.map(([href, name]) => `<tr><td><a href="${href}" debug="1">${name}</a></td></tr>`)
		.join('')}</table>
	<table><tr><td class="NewsTitle">Latest news</td></tr></table>`;

const FALLOUT = episodePage('Fallout (2024) - 02x08 - The Strip', [
	{
		version: 'ETHEL+playWEB+NTb',
		rows: [
			{
				language: 'French',
				links: ['/original/198242/9'],
				details: '0 times edited · 188 Downloads · 398 sequences'
			}
		]
	},
	{
		version: 'ETHEL',
		rows: [
			{
				language: 'English',
				links: ['/original/198242/8', '/updated/1/198242/8'],
				details:
					'<img title="Hearing Impaired" src="/images/hi.jpg" />5 times edited · 612 Downloads'
			},
			{ language: 'Bulgarian', state: '45.20% Completed', links: ['/updated/35/198242/8'] },
			{ language: 'Spanish (Latin America)', links: ['/original/198242/6'] },
			{ language: 'Klingon', links: ['/original/198242/12'] }
		]
	}
]);

describe('Addic7edProvider', () => {
	let provider: Addic7edProvider;
	let pages: Record<string, string | number>;
	const fetchMock = vi.fn(async (input: string | URL | Request) => {
		const url = new URL(String(input));
		const page = pages[url.searchParams.get('search') ?? url.pathname];
		if (typeof page === 'number') return new Response('', { status: page });
		return new Response(page ?? searchPage(), { headers: { 'content-type': 'text/html' } });
	});

	const criteria = (series: Partial<SubtitleSearchCriteria> = {}): SubtitleSearchCriteria => ({
		title: 'The Strip',
		seriesTitle: 'Fallout',
		year: 2024,
		season: 2,
		episode: 8,
		languages: ['fr', 'en', 'es', 'bg'],
		...series
	});
	const found = async (series?: Partial<SubtitleSearchCriteria>) =>
		(await provider.search(criteria(series))).map((result) => result.providerSubtitleId);

	beforeEach(() => {
		vi.stubGlobal('fetch', fetchMock);
		fetchMock.mockClear();
		pages = {};
		provider = new Addic7edProvider({
			id: 'addic7ed',
			name: 'Addic7ed',
			implementation: 'addic7ed',
			enabled: true,
			priority: 1,
			consecutiveFailures: 0,
			requestsPerMinute: 30
		});
	});
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it('reads the finished subtitles of the episode that a search leads to', async () => {
		pages = { 'Fallout 02x08': FALLOUT };
		const results = await provider.search(criteria());
		expect(results).toMatchObject([
			{
				providerSubtitleId: '/original/198242/9',
				language: 'fr',
				title: 'Fallout S02E08',
				releaseName: 'ETHEL+playWEB+NTb',
				isHearingImpaired: false,
				downloadCount: 188,
				uploader: 'anissina'
			},
			{
				// With the corrections that came later.
				providerSubtitleId: '/updated/1/198242/8',
				language: 'en',
				releaseName: 'ETHEL',
				isHearingImpaired: true,
				downloadCount: 612
			},
			{ providerSubtitleId: '/original/198242/6', language: 'es-419' }
		]);
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it('gives only the languages that are asked for', async () => {
		pages = { 'Fallout 02x08': FALLOUT };
		expect(await found({ languages: ['fr'] })).toEqual(['/original/198242/9']);
		expect(await found({ languages: ['pt-BR'] })).toEqual([]);
	});

	it('picks the episode of the series from a list', async () => {
		pages = {
			'Élite 01x01': searchPage(
				['serie/Elite_Force_%28GIGN%29/1/1/Episode_1', 'Elite Force (GIGN) - 01x01 - Episode 1'],
				['serie/%C3%89lite/1/10/Episode_10', 'Élite - 01x10 - Episode 10'],
				['serie/%C3%89lite/1/1/Bienvenidos', 'Élite - 01x01 - Bienvenidos']
			),
			'/serie/%C3%89lite/1/1/Bienvenidos': episodePage('Élite - 01x01 - Bienvenidos', [
				{ version: 'WEB', rows: [{ language: 'French', links: ['/original/138866/2'] }] }
			])
		};
		const series = { seriesTitle: 'Élite', year: 2018, season: 1, episode: 1 };
		expect(await found(series)).toEqual(['/original/138866/2']);
	});

	it('takes nothing of another series, or when it cannot tell which', async () => {
		pages = {
			'Legends 02x08': episodePage('Beast Legends - 02x08 - Pilot', [
				{ version: 'WEB', rows: [{ language: 'French', links: ['/original/1/1'] }] }
			]),
			'Shameless 02x08': searchPage(
				['serie/Shameless_%28UK%29/2/8/A', 'Shameless (UK) - 02x08 - A'],
				['serie/Shameless_%28US%29/2/8/B', 'Shameless (US) - 02x08 - B']
			)
		};
		expect(await found({ seriesTitle: 'Legends' })).toEqual([]);
		expect(await found({ seriesTitle: 'Shameless', year: 2011 })).toEqual([]);
	});

	it('looks the original title up after that of the library', async () => {
		pages = { 'Fallout 02x08': FALLOUT };
		const series = { seriesTitle: 'Retombées', originalTitle: 'Fallout', languages: ['fr'] };
		expect(await found(series)).toEqual(['/original/198242/9']);
	});

	it('does not search for whole seasons', () => {
		expect(provider.canSearch(criteria())).toBe(true);
		expect(provider.canSearch(criteria({ episode: undefined }))).toBe(false);
	});

	it('downloads the file, and says when there are no downloads left today', async () => {
		pages = { 'Fallout 02x08': FALLOUT };
		const [result] = await provider.search(criteria());
		fetchMock.mockResolvedValueOnce(
			new Response('1\n00:00:01,000 --> 00:00:02,000\nBonjour\n', {
				headers: { 'content-type': 'text/srt; charset=UTF-8' }
			})
		);
		expect((await provider.download(result)).toString()).toContain('Bonjour');
		expect(fetchMock.mock.lastCall?.[0]).toBe(`${SITE}/original/198242/9`);

		pages['/original/198242/9'] = '<b>Daily Download count exceeded</b>';
		await expect(provider.download(result)).rejects.toMatchObject({
			name: 'DownloadLimitExceeded'
		});
	});
});
