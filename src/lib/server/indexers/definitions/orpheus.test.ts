/**
 * Orpheus definition tests: the real loader, request builder and response
 * parser, with a fictional answer in the shape of the Gazelle JSON API.
 */

import { dirname, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_MUSIC_PROFILE, gradeMusicRelease } from '#lib/server/music/parse-release.js';
import { createFilterEngine } from '../engine/FilterEngine.js';
import { createSelectorEngine } from '../engine/SelectorEngine.js';
import { TemplateEngine } from '../engine/TemplateEngine.js';
import { YamlDefinitionLoader } from '../loader/YamlDefinitionLoader.js';
import { RequestBuilder } from '../runtime/RequestBuilder.js';
import { ResponseParser } from '../runtime/ResponseParser.js';
import { declaredSeedLimits } from '../seedDefaults.js';
import { Category } from '../types/category.js';

const definitionPath = resolve('data/indexers/definitions/orpheus.yaml');

async function loadDefinition() {
	const result = await new YamlDefinitionLoader(dirname(definitionPath)).loadOne(definitionPath);
	expect(result).not.toBeNull();
	return result!.definition;
}

type Definition = Awaited<ReturnType<typeof loadDefinition>>;

function parse(definition: Definition, body: unknown, settings: Record<string, unknown> = {}) {
	const templateEngine = new TemplateEngine();
	templateEngine.setConfigWithDefaults(settings, definition.settings ?? []);
	const filterEngine = createFilterEngine(templateEngine);
	const selectorEngine = createSelectorEngine(templateEngine, filterEngine);
	return new ResponseParser(definition, templateEngine, filterEngine, selectorEngine).parse(
		JSON.stringify(body),
		definition.search.paths?.[0],
		{
			indexerId: 'orpheus',
			indexerName: 'Orpheus',
			protocol: 'torrent',
			baseUrl: 'https://orpheus.network/'
		}
	);
}

function torrent(torrentId: number, overrides: Record<string, unknown> = {}) {
	return {
		torrentId,
		remasterYear: 1999,
		remasterTitle: '',
		media: 'CD',
		format: 'FLAC',
		encoding: 'Lossless',
		hasLog: false,
		logScore: 0,
		hasCue: false,
		time: '2026-03-04 05:06:07',
		size: 400000000,
		snatches: 12,
		seeders: 5,
		leechers: 1,
		isFreeleech: false,
		isNeutralLeech: false,
		isPersonalFreeleech: false,
		canUseToken: true,
		...overrides
	};
}

function answer(torrents: unknown[]) {
	return {
		status: 'success',
		response: {
			currentPage: 1,
			pages: 1,
			results: [
				{
					groupId: '77',
					groupName: 'Rise &amp; Fall',
					artist: 'Some Band',
					groupYear: 1999,
					releaseType: 'Album',
					torrents
				}
			]
		}
	};
}

describe('Orpheus definition', () => {
	it('searches the music category with the key in a header', async () => {
		const definition = await loadDefinition();
		const templateEngine = new TemplateEngine();
		templateEngine.setConfigWithDefaults({ apikey: 'test-key' }, definition.settings ?? []);
		const builder = new RequestBuilder(
			definition,
			templateEngine,
			createFilterEngine(templateEngine)
		);
		builder.setBaseUrl('https://orpheus.network/');

		const requests = builder.buildSearchRequests({
			searchType: 'music',
			query: 'Some Band Rise & Fall',
			artist: 'Some Band',
			album: 'Rise & Fall'
		});

		expect(requests).toHaveLength(1);
		const url = new URL(requests[0].url);
		expect(url.pathname).toBe('/ajax.php');
		expect(url.searchParams.get('action')).toBe('browse');
		expect(url.searchParams.get('searchstr')).toBe('Some Band Rise & Fall');
		expect(url.searchParams.get('filter_cat[1]')).toBe('1');
		expect(url.href).not.toContain('test-key');
		expect(requests[0].headers.Authorization).toBe('token test-key');
	});

	it('returns one release per torrent, with a name the music profiles can grade', async () => {
		const definition = await loadDefinition();
		const { errors, releases } = parse(
			definition,
			answer([
				torrent(1, { hasLog: true, logScore: 100, hasCue: true }),
				torrent(2, {
					encoding: '24bit Lossless',
					media: 'WEB',
					remasterTitle: 'Deluxe',
					remasterYear: 2019
				}),
				torrent(3, { format: 'MP3', encoding: '320', media: 'WEB' })
			])
		);

		expect(errors).toEqual([]);
		expect(releases.map((release) => release.title)).toEqual([
			'Some Band - Rise & Fall (1999) [Album] [FLAC Lossless / CD / Log (100%) / Cue]',
			'Some Band - Rise & Fall (1999) [Album] [Deluxe 2019] [FLAC 24bit Lossless / WEB]',
			'Some Band - Rise & Fall (1999) [Album] [MP3 320 / WEB]'
		]);
		expect(
			releases.map((release) => gradeMusicRelease(DEFAULT_MUSIC_PROFILE, release).tierLabel)
		).toEqual(['Lossless', 'Lossless 24-bit', 'High-bitrate lossy']);

		const [first] = releases;
		expect(first.downloadUrl).toBe('https://orpheus.network/ajax.php?action=download&id=1');
		expect(first.publishDate.toISOString()).toBe('2026-03-04T05:06:07.000Z');
		expect(first.size).toBe(400000000);
		expect(first.categories).toContain(Category.AUDIO);
	});

	it('leaves freeleech out by default, since the site forbids automatic snatches', async () => {
		const definition = await loadDefinition();
		const body = answer([
			torrent(1, { isFreeleech: true }),
			torrent(2, { isNeutralLeech: true }),
			torrent(3)
		]);

		const byDefault = parse(definition, body).releases;
		expect(byDefault.map((release) => release.guid)).toEqual(['Orpheus-3']);

		const all = parse(definition, body, { hide_freeleech: false }).releases;
		expect(all.map(({ torrent }) => [torrent?.downloadFactor, torrent?.uploadFactor])).toEqual([
			[0, 1],
			[0, 0],
			[1, 1]
		]);
		expect(all.every((release) => !release.downloadUrl.includes('usetoken'))).toBe(true);
	});

	it('declares no seeding limit, which would stop the seeding', async () => {
		expect(declaredSeedLimits(await loadDefinition())).toEqual({});
	});

	it('returns nothing for an empty answer', async () => {
		const definition = await loadDefinition();
		expect(
			parse(definition, { status: 'success', response: { results: [], youMightLike: [] } }).releases
		).toEqual([]);
	});
});
