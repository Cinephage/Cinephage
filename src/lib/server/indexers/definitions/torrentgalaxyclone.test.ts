import { dirname, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FilterEngine } from '../engine/FilterEngine.js';
import { SelectorEngine } from '../engine/SelectorEngine.js';
import { TemplateEngine } from '../engine/TemplateEngine.js';
import { RequestBuilder } from '../runtime/RequestBuilder.js';
import { ResponseParser } from '../runtime/ResponseParser.js';
import { YamlDefinitionLoader } from '../loader/YamlDefinitionLoader.js';

const definitionPath = resolve('data/indexers/definitions/torrentgalaxyclone.yaml');

async function loadDefinition() {
	const loader = new YamlDefinitionLoader(dirname(definitionPath));
	const result = await loader.loadOne(definitionPath);
	expect(result).not.toBeNull();
	return result!.definition;
}

/** A result row as the site sends it: the last cell repeats the others for phones. */
function row(added: string, imdbHref = '/get-posts/keywords:tt1375666'): string {
	return `<div class="tgxtablerow txlight">
		<div class="tgxtablecell shrink rounded txlight"><a href="/get-posts/category:Movies:time:10D"><small>Movies</small></a></div>
		<div class="tgxtablecell collapsehide rounded txlight"></div>
		<div class="tgxtablecell collapsehide rounded txlight"></div>
		<div class="tgxtablecell clickable-row click textshadow rounded txlight">
			<a title="Example Movie 2010 1080p" href="/post-detail/abc123/example-movie/"><b>Example Movie</b></a>
			<a href="${imdbHref}">imdb</a>
		</div>
		<div class="tgxtablecell collapsehide rounded txlight"></div>
		<div class="tgxtablecell collapsehide rounded txlight">-</div>
		<div class="tgxtablecell clickable-row click collapsehide rounded txlight"><span class="username">someone</span></div>
		<div class="tgxtablecell collapsehide rounded txlight"><span class="badge badge-secondary txlight">2.5&nbsp;GB</span></div>
		<div class="tgxtablecell collapsehide rounded txlight"><font><a class="badge badge-secondary txlight">7</a></font></div>
		<div class="tgxtablecell collapsehide rounded txlight"><span class="badge badge-warning" title="Views"><font><b>999</b></font></span></div>
		<div class="tgxtablecell collapsehide rounded txlight"><span title="Seeders/Leechers">[<font><b>50</b></font>/<font><b>5</b></font>]</span></div>
		<div class="tgxtablecell collapsehide rounded txlight"><small class="added-date">${added}</small></div>
		<div class="tgxtablecell bighide rounded txlight"><table><tbody><tr>
			<td>Size <span class="badge badge-secondary">2.5&nbsp;GB</span></td>
			<td>Added ${added}</td>
		</tr></tbody></table></div>
	</div>`;
}

async function parseRow(html: string) {
	const definition = await loadDefinition();
	const templateEngine = new TemplateEngine();
	templateEngine.setConfigWithDefaults({}, definition.settings ?? []);
	const filterEngine = new FilterEngine(templateEngine);
	const parser = new ResponseParser(
		definition,
		templateEngine,
		filterEngine,
		new SelectorEngine(templateEngine, filterEngine)
	);
	const result = parser.parse(html, definition.search.paths?.[0], {
		indexerId: 'torrentgalaxyclone',
		indexerName: 'TorrentGalaxy Clone',
		protocol: 'torrent',
		baseUrl: 'https://torrentgalaxy.one/'
	});
	expect(result.errors).toEqual([]);
	expect(result.releases).toHaveLength(1);
	return result.releases[0];
}

describe('TorrentGalaxy Clone definition', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2027-01-01T12:00:00Z'));
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('sends the cookie the search page asks for', async () => {
		const definition = await loadDefinition();
		const templateEngine = new TemplateEngine();
		templateEngine.setConfigWithDefaults({}, definition.settings ?? []);
		const [request] = new RequestBuilder(
			definition,
			templateEngine,
			new FilterEngine()
		).buildSearchRequests({ searchType: 'basic', query: 'example' });

		expect(request.headers.Cookie).toBe('tgok=1');
		expect(definition.download?.headers).toEqual({});
	});

	it('reads the size, the peers and the IMDb id of a row', async () => {
		const release = await parseRow(row('16/12/26 10:44'));

		expect(release.title).toBe('Example Movie 2010 1080p');
		expect(release.size).toBe(Math.round(2.5 * 1024 ** 3));
		expect(release.seeders).toBe(50);
		expect(release.leechers).toBe(5);
		expect(release.imdbId).toBe('tt1375666');
		expect(release.downloadUrl).toBe('https://torrentgalaxy.one/post-detail/abc123/example-movie/');
	});

	it('reads the IMDb id when the link has trailing segments', async () => {
		const release = await parseRow(row('16/12/26 10:44', '/get-posts/keywords:tt0944947:foo'));
		expect(release.imdbId).toBe('tt0944947');
	});

	it.each([
		['5 Mins ago', '2027-01-01T11:55:00.000Z'],
		['1Hrs ago', '2027-01-01T11:00:00.000Z'],
		['16/12/26 10:44', '2026-12-16T10:44:00.000Z'],
		['10/12/26 13:20', '2026-12-10T13:20:00.000Z']
	])('reads the date "%s"', async (added, expected) => {
		const release = await parseRow(row(added));
		expect(release.publishDate.toISOString()).toBe(expected);
	});
});
