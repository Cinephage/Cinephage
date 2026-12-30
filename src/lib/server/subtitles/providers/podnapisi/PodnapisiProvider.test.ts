import { describe, expect, it } from 'vitest';

import { parseInfoPage, parseSearchBlocks, titlesMatch } from './PodnapisiProvider';

/**
 * Markup copied from en.slo-podnapisi.net: the search page renders one
 * `div.podnapisi_okno_podatki` per subtitle (the "fresh subtitles" sidebar uses
 * `svezi_podnapisi_*` classes and must not be read as a result), and the info
 * page carries the season and episode in its document title.
 */
const searchPage = `
<div id="podnapisi_okno_podatki">
	<div class="podnapisi_okno_podatki">
		<div class="podnapisi_podnapisa_razdeli_zgornjo_vrsto">
			<span class="podnapisi_podnapis_text_levo"><a href="https://en.slo-podnapisi.net/info/p/33276/l/2021/i/candyman/">Candyman (2021)</a> <img class="aktivacija_jezik_kvaliteta" title="HD" src="../nastavitve/slike/HD.gif"></span>
			<img class="podnapisi_jezik_slikca" src="https://en.slo-podnapisi.net/nastavitve/slike/en.png">
			<span class="podnapisi_naslov_text_fps">23,976</span>
			<span class="podnapisi_naslov_text_st_cd">1</span>
			<span class="podnapisi_naslov_text_prenosi">427</span>
		</div>
		<div class="podnapisi_podnapisa_razdeli_spodnjo_vrsto">
			<span class="podnapisi_naslov_text_datum"><b>Date:</b><span class="crna_barva">16.09.2021</span></span>
		</div>
	</div>
	<div class="podnapisi_okno_podatki">
		<div class="podnapisi_podnapisa_razdeli_zgornjo_vrsto">
			<span class="podnapisi_podnapis_text_levo"><a href="https://en.slo-podnapisi.net/info/p/35466/l/2010/i/the-walking-dead/">The Walking Dead (2010)</a></span>
			<img class="podnapisi_jezik_slikca" src="https://en.slo-podnapisi.net/nastavitve/slike/en.png">
			<span class="podnapisi_naslov_text_fps">24</span>
			<span class="podnapisi_naslov_text_st_cd">1</span>
			<span class="podnapisi_naslov_text_prenosi">458</span>
		</div>
	</div>
</div>
<div class="svezi_podnapisi_tabela_ime">
	<a href="https://en.slo-podnapisi.net/info/p/37878/l/2004/i/vera-drake/">Vera Drake (2004)</a>
</div>`;

describe('parseSearchBlocks', () => {
	it('reads one block per subtitle, ignoring the fresh-subtitles sidebar', () => {
		const blocks = parseSearchBlocks(searchPage);

		expect(blocks).toHaveLength(2);
		expect(blocks[0]).toMatchObject({
			id: '33276',
			title: 'Candyman',
			year: 2021,
			language: 'en',
			downloads: 427,
			infoUrl: 'https://en.slo-podnapisi.net/info/p/33276/l/2021/i/candyman/'
		});
		expect(blocks[1]).toMatchObject({ id: '35466', title: 'The Walking Dead', year: 2010 });
	});

	it('keeps a regional language the site carries', () => {
		const croatian = searchPage.replace(
			'en.slo-podnapisi.net/nastavitve/slike/en.png',
			'en.slo-podnapisi.net/nastavitve/slike/hr.png'
		);

		expect(parseSearchBlocks(croatian)[0].language).toBe('hr');
	});
});

describe('parseInfoPage', () => {
	it('reads the season and episode an episode page states in its title', () => {
		const html = `<html><head><title>The Walking Dead (2010) - Season: 11 - Episode: 21 - English subtitles</title></head>
			<body><a class="btn" href="/prenesi-podnapis/prenos/b97d2c1a6d1fac49ac3b80429f8c7447.zip/"><span class="download">DOWNLOAD</span></a></body></html>`;

		expect(parseInfoPage(html)).toEqual({
			season: 11,
			episode: 21,
			zipUrl:
				'https://en.slo-podnapisi.net/prenesi-podnapis/prenos/b97d2c1a6d1fac49ac3b80429f8c7447.zip/'
		});
	});

	it('reads a movie page, which states no season or episode', () => {
		const html = `<html><head><title>Candyman (2021) - English subtitles</title></head>
			<body><a href="https://en.slo-podnapisi.net/prenesi-podnapis/prenos/5a49bf547cbaf1aca949416afb8698f0.zip/">Download</a></body></html>`;

		const info = parseInfoPage(html);

		expect(info.season).toBeUndefined();
		expect(info.episode).toBeUndefined();
		expect(info.zipUrl).toContain('5a49bf547cbaf1aca949416afb8698f0');
	});

	it('reports no download link when the page has none', () => {
		expect(
			parseInfoPage('<html><head><title>Nothing</title></head></html>').zipUrl
		).toBeUndefined();
	});
});

describe('titlesMatch', () => {
	it('accepts the same name across case, accents and a leading article', () => {
		expect(titlesMatch('Candyman', 'CANDYMAN')).toBe(true);
		expect(titlesMatch('Walking Dead', 'The Walking Dead')).toBe(true);
		expect(titlesMatch('Amelie', 'Amélie')).toBe(true);
		expect(titlesMatch('Тихий берег', 'Тихий Берег')).toBe(true);
	});

	it('does not take a related show for the one that was asked for', () => {
		expect(titlesMatch('The Walking Dead', 'Tales Of The Walking Dead')).toBe(false);
		expect(titlesMatch('The Walking Dead', 'Fear The Walking Dead')).toBe(false);
		expect(titlesMatch('Тихий Берег 2', 'Белая Ночь 2')).toBe(false);
	});
});
