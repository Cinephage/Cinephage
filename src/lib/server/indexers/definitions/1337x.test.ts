/**
 * 1337x definition tests.
 *
 * The rows keep the markup of the site: the size cell repeats the seeders in a
 * span, and the age of a release decides how much of its date is shown.
 */

import { dirname, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFilterEngine } from '../engine/FilterEngine.js';
import { createSelectorEngine } from '../engine/SelectorEngine.js';
import { TemplateEngine } from '../engine/TemplateEngine.js';
import { YamlDefinitionLoader } from '../loader/YamlDefinitionLoader.js';
import { ResponseParser } from '../runtime/ResponseParser.js';

const definitionPath = resolve('data/indexers/definitions/1337x.yaml');

async function parseRow(date: string, size = '9.4 GB') {
	const loader = new YamlDefinitionLoader(dirname(definitionPath));
	const { definition } = (await loader.loadOne(definitionPath))!;
	const templateEngine = new TemplateEngine();
	templateEngine.setConfigWithDefaults({}, definition.settings ?? []);
	const filterEngine = createFilterEngine(templateEngine);
	const selectorEngine = createSelectorEngine(templateEngine, filterEngine);
	const parser = new ResponseParser(definition, templateEngine, filterEngine, selectorEngine);
	const html = `<table><tbody><tr>
		<td class="coll-1 name"><a href="/sub/42/0/" class="icon"><i class="flaticon-hd"></i></a><a href="/torrent/1/Some-Movie/">Some.Movie.2021.1080p.WEB.H264-GROUP</a><span class="comments">11</span></td>
		<td class="coll-2 seeds">3980</td>
		<td class="coll-3 leeches">675</td>
		<td class="coll-date">${date}</td>
		<td class="coll-4 size mob-user">${size}<span class="seeds">3980</span></td>
		<td class="coll-5 user"><a href="/user/someone/">someone</a></td>
	</tr></tbody></table>`;
	const { releases } = parser.parse(html, undefined, {
		indexerId: '1337x',
		indexerName: '1337x',
		protocol: 'torrent',
		baseUrl: 'https://1337x.to/'
	});
	expect(releases).toHaveLength(1);
	return releases[0];
}

describe('1337x definition', () => {
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date('2026-12-31T18:30:00Z'));
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('reads the size without the seeders the cell repeats', async () => {
		expect((await parseRow('3:21pm')).size).toBe(Math.round(9.4 * 1024 ** 3));
		const release = await parseRow('3:21pm', '797.7 MB');
		expect(release.size).toBe(Math.round(797.7 * 1024 ** 2));
		expect(release.seeders).toBe(3980);
	});

	it.each([
		['3:21pm', '2026-12-31T15:21:00.000Z'],
		['12:05am', '2026-12-31T00:05:00.000Z'],
		['11:04pm', '2026-12-30T23:04:00.000Z'],
		['11am Dec. 6th', '2026-12-06T11:00:00.000Z'],
		['12am Dec. 22nd', '2026-12-22T00:00:00.000Z'],
		['12pm Dec. 11th', '2026-12-11T12:00:00.000Z'],
		["Dec. 22nd '21", '2021-12-22T00:00:00.000Z'],
		["Jun. 13th '12", '2012-06-13T00:00:00.000Z']
	])('reads the date "%s"', async (shown, expected) => {
		expect((await parseRow(shown)).publishDate.toISOString()).toBe(expected);
	});

	it('puts a day without a year in the past year when it is still to come', async () => {
		vi.setSystemTime(new Date('2027-01-02T08:00:00Z'));
		expect((await parseRow('6pm Dec. 8th')).publishDate.toISOString()).toBe(
			'2026-12-08T18:00:00.000Z'
		);
	});
});
