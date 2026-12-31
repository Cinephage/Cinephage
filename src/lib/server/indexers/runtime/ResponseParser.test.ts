import { describe, it, expect } from 'vitest';
import { ResponseParser } from './ResponseParser';
import { createTemplateEngine } from '../engine/TemplateEngine';
import { createFilterEngine } from '../engine/FilterEngine';
import { createSelectorEngine } from '../engine/SelectorEngine';
import type { YamlDefinition } from '../schema/yamlDefinition';

function createParser(): ResponseParser {
	const definition = {
		id: 'test-json-indexer',
		name: 'Test JSON Indexer',
		type: 'private',
		protocol: 'torrent',
		links: ['https://example.test'],
		caps: {},
		search: {
			paths: [{ path: '/api', method: 'get', inputs: {} }],
			response: { type: 'json' },
			rows: { selector: '$' },
			fields: { title: { selector: 'title' } }
		}
	} as unknown as YamlDefinition;

	const templateEngine = createTemplateEngine();
	const filterEngine = createFilterEngine(templateEngine);
	const selectorEngine = createSelectorEngine(templateEngine, filterEngine);

	return new ResponseParser(definition, templateEngine, filterEngine, selectorEngine);
}

const context = {
	indexerId: 'test-json-indexer',
	indexerName: 'Test JSON Indexer',
	protocol: 'torrent' as const,
	baseUrl: 'https://example.test'
};

describe('ResponseParser - empty JSON body', () => {
	it('reports a clear "empty response body" error instead of the raw JSON.parse message', () => {
		const parser = createParser();

		const result = parser.parse('', undefined, context);

		expect(result.releases).toHaveLength(0);
		expect(result.errors).toHaveLength(1);
		expect(result.errors[0]).toContain('Indexer returned an empty response body');
		expect(result.errors[0]).not.toContain('Unexpected end of JSON input');
	});

	it('also treats a whitespace-only body as empty', () => {
		const parser = createParser();

		const result = parser.parse('   \n  ', undefined, context);

		expect(result.errors[0]).toContain('Indexer returned an empty response body');
	});

	it('still parses a genuinely empty JSON array as zero results with no error', () => {
		const parser = createParser();

		const result = parser.parse('[]', undefined, context);

		expect(result.releases).toHaveLength(0);
		expect(result.errors).toHaveLength(0);
	});
});

function createCommentsParser(): ResponseParser {
	const definition = {
		id: 'test-json-indexer',
		name: 'Test JSON Indexer',
		type: 'private',
		protocol: 'torrent',
		links: ['https://example.test'],
		caps: {},
		search: {
			paths: [{ path: '/api', method: 'get', inputs: {} }],
			response: { type: 'json' },
			rows: { selector: '$' },
			fields: {
				title: { selector: 'title' },
				details: { selector: 'comments' },
				download: { selector: 'download' }
			}
		}
	} as unknown as YamlDefinition;

	const templateEngine = createTemplateEngine();
	const filterEngine = createFilterEngine(templateEngine);
	const selectorEngine = createSelectorEngine(templateEngine, filterEngine);

	return new ResponseParser(definition, templateEngine, filterEngine, selectorEngine);
}

describe('ResponseParser - scraped URL scheme safety', () => {
	it('resolves relative comments URLs against the indexer base', () => {
		const parser = createCommentsParser();

		const result = parser.parse(
			'[{"title":"Release","comments":"/torrents/123","download":"https://example.test/torrent/1.torrent"}]',
			undefined,
			context
		);

		expect(result.releases[0].commentsUrl).toBe('https://example.test/torrents/123');
	});

	it('drops javascript: URLs instead of passing them through to the UI', () => {
		const parser = createCommentsParser();

		const result = parser.parse(
			'[{"title":"Release","comments":"javascript:fetch(document.cookie)","download":"https://example.test/torrent/2.torrent"}]',
			undefined,
			context
		);

		// The search UI renders commentsUrl as a clickable href - a scraped
		// javascript: value must never survive parsing.
		expect(result.releases[0].commentsUrl ?? '').not.toMatch(/^javascript:/i);
	});

	it('drops data: URLs', () => {
		const parser = createCommentsParser();

		const result = parser.parse(
			'[{"title":"Release","comments":"data:text/html,hello","download":"https://example.test/torrent/3.torrent"}]',
			undefined,
			context
		);

		expect(result.releases[0].commentsUrl ?? '').not.toMatch(/^data:/i);
	});
});

describe('ResponseParser - tracker-declared seeding requirement', () => {
	function parser(): ResponseParser {
		const definition = {
			id: 'test-seeding-indexer',
			name: 'Test Seeding Indexer',
			type: 'private',
			protocol: 'torrent',
			links: ['https://example.test'],
			caps: {},
			search: {
				paths: [{ path: '/api', method: 'get', inputs: {} }],
				response: { type: 'json' },
				rows: { selector: '$' },
				fields: {
					title: { selector: 'title' },
					download: { selector: 'download' },
					// Cardigann declares these statically for most private trackers.
					minimumratio: { text: '1.0' },
					minimumseedtime: { text: '172800' }
				}
			}
		} as unknown as YamlDefinition;

		const templateEngine = createTemplateEngine();
		const filterEngine = createFilterEngine(templateEngine);
		const selectorEngine = createSelectorEngine(templateEngine, filterEngine);
		return new ResponseParser(definition, templateEngine, filterEngine, selectorEngine);
	}

	it('keeps the declared ratio and converts seed time to minutes', () => {
		const result = parser().parse(
			'[{"title":"Release","download":"https://example.test/torrent/1.torrent"}]',
			undefined,
			context
		);

		expect(result.releases[0].torrent?.minimumRatio).toBe(1);
		// 172800 s = 2880 min = 2 days
		expect(result.releases[0].torrent?.minimumSeedTime).toBe(2880);
	});
});

function createSequentialResultParser(): ResponseParser {
	const definition = {
		id: 'test-sequential-json-indexer',
		name: 'Test Sequential JSON Indexer',
		type: 'private',
		protocol: 'torrent',
		links: ['https://example.test'],
		caps: {},
		search: {
			paths: [{ path: '/api', method: 'get', inputs: {} }],
			response: { type: 'json' },
			rows: { selector: 'torrentList' },
			fields: {
				title_test: {
					selector: 'name',
					optional: true,
					filters: [{ name: 're_replace', args: ['(?i)^\\[REQ(UEST(ED)?)?\\]\\s*', ''] }]
				},
				title: {
					text: '{{ if .Result.title_test }}{{ .Result.title_test }}{{ else }}Indexer did not provide a title{{ end }}'
				},
				_id: { selector: 'fid' },
				_filename: { selector: 'filename' },
				details: { text: '/torrent/{{ .Result._id }}' },
				download: { text: '/download/{{ .Result._id }}/{{ .Result._filename }}' }
			}
		}
	} as unknown as YamlDefinition;

	const templateEngine = createTemplateEngine();
	const filterEngine = createFilterEngine(templateEngine);
	const selectorEngine = createSelectorEngine(templateEngine, filterEngine);

	return new ResponseParser(definition, templateEngine, filterEngine, selectorEngine);
}

describe('ResponseParser - sequential .Result field expansion', () => {
	it('lets a later JSON field reference an earlier extracted field', () => {
		const parser = createSequentialResultParser();

		const result = parser.parse(
			JSON.stringify({
				torrentList: [
					{
						fid: 777777,
						name: '[REQ] Some.Show.S01E01.720p.HDTV.x264-GROUP',
						filename: 'torrent-file-name'
					}
				]
			}),
			undefined,
			context
		);

		expect(result.releases).toHaveLength(1);
		const release = result.releases[0];
		expect(release.title).toBe('Some.Show.S01E01.720p.HDTV.x264-GROUP');
		expect(release.commentsUrl).toBe('https://example.test/torrent/777777');
		expect(release.downloadUrl).toBe('https://example.test/download/777777/torrent-file-name');
	});

	it('keeps the fallback title intact when the optional field is missing', () => {
		const parser = createSequentialResultParser();

		const result = parser.parse(
			JSON.stringify({ torrentList: [{ fid: 1, filename: 'f', name: '' }] }),
			undefined,
			context
		);

		expect(result.releases[0].title).toBe('Indexer did not provide a title');
		expect(result.releases[0].commentsUrl).toBe('https://example.test/torrent/1');
	});
});

function createSequentialResultHtmlParser(): ResponseParser {
	const definition = {
		id: 'test-sequential-html-indexer',
		name: 'Test Sequential HTML Indexer',
		type: 'private',
		protocol: 'torrent',
		links: ['https://example.test'],
		caps: {},
		search: {
			paths: [{ path: '/list', method: 'get', inputs: {} }],
			response: { type: 'html' },
			rows: { selector: 'item' },
			fields: {
				title: { selector: 'h1' },
				download: { text: 'https://example.test/dl/{{ .Result.title }}.torrent' }
			}
		}
	} as unknown as YamlDefinition;

	const templateEngine = createTemplateEngine();
	const filterEngine = createFilterEngine(templateEngine);
	const selectorEngine = createSelectorEngine(templateEngine, filterEngine);

	return new ResponseParser(definition, templateEngine, filterEngine, selectorEngine);
}

describe('ResponseParser - sequential .Result on HTML rows', () => {
	it('exposes the extracted HTML title to the fields after it', () => {
		const parser = createSequentialResultHtmlParser();

		const result = parser.parse(
			'<rss><item><h1>Some.Release.1080p</h1></item></rss>',
			undefined,
			context
		);

		expect(result.releases).toHaveLength(1);
		expect(result.releases[0].title).toBe('Some.Release.1080p');
		expect(result.releases[0].downloadUrl).toBe(
			'https://example.test/dl/Some.Release.1080p.torrent'
		);
	});
});

describe('ResponseParser - several category elements', () => {
	function parse(type: 'html' | 'xml' | 'json' | undefined, content: string, category: object) {
		const definition = {
			id: 'test-category-indexer',
			name: 'Test Category Indexer',
			type: 'private',
			protocol: 'torrent',
			links: ['https://example.test'],
			caps: { categorymappings: [{ id: 'hd', cat: 'Movies/HD' }] },
			search: {
				paths: [{ path: '/api', method: 'get', inputs: {} }],
				response: type && { type },
				rows: { selector: type === 'json' ? '$' : 'li' },
				fields: {
					title: { selector: type === 'json' ? 'title' : 'b' },
					download: { text: 'https://example.test/1.torrent' },
					category
				}
			}
		} as unknown as YamlDefinition;

		const templateEngine = createTemplateEngine();
		const filterEngine = createFilterEngine(templateEngine);
		const selectorEngine = createSelectorEngine(templateEngine, filterEngine);
		const parser = new ResponseParser(definition, templateEngine, filterEngine, selectorEngine);
		return parser.parse(content, undefined, context).releases.map((release) => release.categories);
	}

	const row = '<ul><li><b>Release</b><i>hd</i><i class="tv">5000</i></li></ul>';

	it('maps every one of them in an XML response', () => {
		expect(parse('xml', row, { selector: 'i' })).toEqual([[2040, 5000]]);
	});

	it('reads only the first one in an HTML response', () => {
		expect(parse('html', row, { selector: 'i' })).toEqual([[2040]]);
	});

	it('goes by the start of the page when the definition declares no response type', () => {
		expect(parse(undefined, row, { selector: 'i' })).toEqual([[2040]]);
		expect(parse(undefined, `<?xml version="1.0"?>${row}`, { selector: 'i' })).toEqual([
			[2040, 5000]
		]);
	});

	it('leaves the ids of a JSON list as they are', () => {
		const json = '[{"title":"Release","category":[2000,8000,102000]}]';

		expect(parse('json', json, { selector: 'category' })).toEqual([[2000, 8000, 102000]]);
	});

	it.each([
		['a namespaced tag', { selector: 'media|category' }],
		['an invalid selector', { selector: 'i[' }],
		['an invalid case selector', { selector: 'i', case: { 'a|b': '5000' } }]
	])('keeps the release when its category cannot be read: %s', (_case, category) => {
		expect(parse('xml', row, category)).toEqual([[]]);
		expect(parse('xml', row, { ...category, optional: true })).toEqual([[]]);
	});

	it('keeps the first category when only a later one cannot be read', () => {
		const category = { selector: 'i', case: { ':not(.tv)': '2000', 'a|b': '5000' } };

		expect(parse('xml', row, category)).toEqual([[2000]]);
	});
});

describe('ResponseParser - the entries an answer held', () => {
	function parse(type: 'xml' | 'json', content: string, rows?: object) {
		const definition = {
			id: 'test-entries-indexer',
			name: 'Test Entries Indexer',
			type: 'private',
			protocol: 'torrent',
			links: ['https://example.test'],
			caps: {},
			search: {
				paths: [{ path: '/api', method: 'get', inputs: {} }],
				response: { type },
				rows: rows ?? { selector: type === 'json' ? '$' : 'li' },
				fields: {
					title: { selector: type === 'json' ? 'title' : 'b' },
					download: { text: 'https://example.test/1.torrent' }
				}
			}
		} as unknown as YamlDefinition;

		const templateEngine = createTemplateEngine();
		const filterEngine = createFilterEngine(templateEngine);
		const selectorEngine = createSelectorEngine(templateEngine, filterEngine);
		const parser = new ResponseParser(definition, templateEngine, filterEngine, selectorEngine);
		const { releases, entries } = parser.parse(content, undefined, context);
		return { releases: releases.length, entries };
	}

	// The second entry has no title, so no release can be read from it.
	const list = '<ul><li><b>One</b></li><li><i>Two</i></li><li><b>Three</b></li></ul>';
	const json = '[{"title":"One"},{"size":2},{"title":"Three"}]';

	it('counts the entries no release could be read from', () => {
		expect(parse('xml', list)).toEqual({ releases: 2, entries: 3 });
		expect(parse('json', json)).toEqual({ releases: 2, entries: 3 });
		expect(parse('json', json, {})).toEqual({ releases: 2, entries: 3 });
	});

	it('counts the rows a definition filters out', () => {
		const filters = [{ name: 're_replace', args: ['^.*Two.*$', ''] }];
		const titled = '<ul><li><b>One</b></li><li><b>Two</b></li><li><b>Three</b></li></ul>';
		const titledJson = '[{"title":"One"},{"title":"Two"},{"title":"Three"}]';

		expect(parse('xml', titled, { selector: 'li', filters })).toEqual({ releases: 2, entries: 3 });
		expect(parse('json', titledJson, { selector: '$', filters })).toEqual({
			releases: 2,
			entries: 3
		});
	});

	it('leaves out the rows a definition skips at the top', () => {
		expect(parse('xml', list, { selector: 'li', after: 1 })).toEqual({ releases: 1, entries: 2 });
		expect(parse('json', json, { selector: '$', after: 1 })).toEqual({ releases: 1, entries: 2 });
	});

	it('is 0 for an answer without entries, and for one that cannot be parsed', () => {
		expect(parse('xml', '<ul></ul>')).toEqual({ releases: 0, entries: 0 });
		expect(parse('json', '[]')).toEqual({ releases: 0, entries: 0 });
		expect(parse('json', '{')).toEqual({ releases: 0, entries: 0 });
	});
});
