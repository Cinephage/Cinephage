import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { YamlDefinitionLoader } from '../loader/YamlDefinitionLoader';
import { YamlIndexerFactory } from '../loader/YamlIndexerFactory';
import { getNewznabCapabilitiesProvider } from '../newznab/NewznabCapabilitiesProvider';
import {
	AUDIO_CATEGORIES,
	BOOK_CATEGORIES,
	Category,
	MOVIE_CATEGORIES,
	TV_CATEGORIES,
	type IndexerConfig,
	type SearchCriteria
} from '../types';

const { httpGet } = vi.hoisted(() => ({ httpGet: vi.fn() }));

vi.mock('../http/IndexerHttp', async (importOriginal) => ({
	...(await importOriginal<typeof import('../http/IndexerHttp')>()),
	createIndexerHttp: () => ({
		get: httpGet,
		setCookies: vi.fn(),
		parseAndStoreCookies: vi.fn()
	})
}));
vi.mock('../status', () => ({
	getPersistentStatusTracker: () => ({ initialize: vi.fn() })
}));

/** Custom trees both as subcategories of a standard parent and as parents of their own. */
const CAPS_XML = `<?xml version="1.0" encoding="UTF-8"?>
<caps>
	<limits default="100" max="100"/>
	<searching>
		<search available="yes" supportedParams="q"/>
		<tv-search available="yes" supportedParams="q,tvdbid,season,ep"/>
		<movie-search available="yes" supportedParams="q,imdbid"/>
	</searching>
	<categories>
		<category id="2000" name="Movies">
			<subcat id="2040" name="HD"/>
			<subcat id="2145" name="Custom UHD"/>
		</category>
		<category id="2200" name="Custom Movies"><subcat id="2240" name="HD"/></category>
		<category id="3000" name="Audio"><subcat id="3110" name="Custom"/></category>
		<category id="5000" name="TV"><subcat id="5140" name="Custom HD"/></category>
		<category id="7000" name="Books"><subcat id="7130" name="Custom"/></category>
		<category id="custom" name="Not numeric"/>
	</categories>
</caps>`;

const EMPTY_FEED = '<?xml version="1.0"?><rss version="2.0"><channel></channel></rss>';

function answer(body: string) {
	return { body, status: 200, headers: new Headers({ 'content-type': 'text/xml' }), url: '' };
}

async function requestedCategories(
	criteria: SearchCriteria,
	options: { caps?: string | null; config?: Partial<IndexerConfig> } = {}
): Promise<number[] | null> {
	const { caps = CAPS_XML, config = {} } = options;
	const searches: URLSearchParams[] = [];
	httpGet.mockImplementation(async (url: string) => {
		const params = new URL(url).searchParams;
		if (params.get('t') === 'caps') {
			if (caps === null) throw new Error('caps unavailable');
			return answer(caps);
		}
		searches.push(params);
		return answer(EMPTY_FEED);
	});

	const loader = new YamlDefinitionLoader(resolve('data/indexers/definitions'));
	const definitionId = config.definitionId ?? 'newznab';
	await loader.loadOne(resolve(`data/indexers/definitions/${definitionId}.yaml`));
	const id = crypto.randomUUID();
	const indexer = await new YamlIndexerFactory(loader).createIndexer({
		id,
		name: 'Test server',
		definitionId,
		protocol: 'usenet',
		baseUrl: `https://${id}.test/api`,
		enabled: true,
		priority: 25,
		enableAutomaticSearch: true,
		enableInteractiveSearch: true,
		settings: { apikey: 'secret-key' },
		...config
	} as IndexerConfig);
	await indexer.search(criteria);

	expect(searches.length).toBeGreaterThan(0);
	return searches[0].get('cat')?.split(',').map(Number) ?? null;
}

const movie: SearchCriteria = { searchType: 'movie', query: 'The Example' };
const tv: SearchCriteria = { searchType: 'tv', query: 'My Show', season: 1 };
const music: SearchCriteria = { searchType: 'music', query: 'Artist Album' };

describe('Newznab server categories in searches', () => {
	beforeEach(() => {
		httpGet.mockReset();
		getNewznabCapabilitiesProvider().clearAllCache();
	});

	it('adds the movie categories of the server to the standard ones', async () => {
		const requested = await requestedCategories(movie);

		expect(requested).toEqual([...MOVIE_CATEGORIES, 2145, 2200, 2240]);
	});

	it('adds only the TV categories to a TV search', async () => {
		expect(await requestedCategories(tv)).toEqual([...TV_CATEGORIES, 5140]);
	});

	it('extends a search that passes the standard list explicitly', async () => {
		const requested = await requestedCategories({ ...movie, categories: [...MOVIE_CATEGORIES] });

		expect(requested).toEqual([...MOVIE_CATEGORIES, 2145, 2200, 2240]);
	});

	it('extends a search that names the parent category among others', async () => {
		const requested = await requestedCategories({ ...movie, categories: [2000, 2040] });

		expect(requested).toEqual([2000, 2040, 2145, 2200, 2240]);
	});

	it('leaves a search for single categories as narrow as requested', async () => {
		const requested = await requestedCategories({ ...movie, categories: [Category.MOVIES_UHD] });

		expect(requested).toEqual([Category.MOVIES_UHD]);
	});

	it('uses the standard list when the capabilities are unavailable', async () => {
		expect(await requestedCategories(movie, { caps: null })).toEqual([...MOVIE_CATEGORIES]);
	});

	it('sends a configured category restriction exactly as configured', async () => {
		const requested = await requestedCategories(movie, {
			config: { additionalCategories: [2000, 2040] }
		});

		expect(requested).toEqual([2000, 2040]);
	});

	it('keeps an open search free of categories', async () => {
		expect(await requestedCategories(movie, { config: { additionalCategories: [] } })).toBeNull();
	});

	it('adds only the audio categories to a music search', async () => {
		expect(await requestedCategories(music)).toEqual([...AUDIO_CATEGORIES, 3110]);
	});

	it('extends a music search that passes the standard list explicitly', async () => {
		const requested = await requestedCategories({ ...music, categories: [...AUDIO_CATEGORIES] });

		expect(requested).toEqual([...AUDIO_CATEGORIES, 3110]);
	});

	it('leaves a music search for single categories as narrow as requested', async () => {
		const requested = await requestedCategories({
			...music,
			categories: [Category.AUDIO_LOSSLESS]
		});

		expect(requested).toEqual([Category.AUDIO_LOSSLESS]);
	});

	it('sends a configured category restriction of a music search exactly as configured', async () => {
		const requested = await requestedCategories(music, {
			config: { additionalCategories: [3000, 3040] }
		});

		expect(requested).toEqual([3000, 3040]);
	});

	it('adds none of the server to the standard categories of a book search', async () => {
		const book: SearchCriteria = { searchType: 'book', query: 'Author Title' };

		expect(await requestedCategories(book)).toEqual([...BOOK_CATEGORIES]);
	});

	it('does not change Torznab searches', async () => {
		const requested = await requestedCategories(movie, { config: { definitionId: 'torznab' } });

		expect(requested).toEqual([...MOVIE_CATEGORIES]);
	});
});
