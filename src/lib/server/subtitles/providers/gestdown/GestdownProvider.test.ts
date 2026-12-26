import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SubtitleSearchCriteria } from '../../types';
import { TooManyRequests } from '../../errors/ProviderErrors';
import { GestdownProvider } from './GestdownProvider';

vi.mock('#lib/server/http/ssrf-protection.js', () => ({
	fetchWithTimeout: vi.fn(async (url: string, init?: RequestInit) => fetch(url, init)),
	resolveAndValidateUrl: vi.fn().mockResolvedValue({ safe: true }),
	UnsafeUrlError: class UnsafeUrlError extends Error {}
}));

const API = 'https://api.gestdown.info';
const UK = { id: 'uk', name: 'Shameless (UK)', tvDbId: 73323, tmdbId: 2003 };
const US = { id: 'us', name: 'Shameless (US)', tvDbId: 161511, tmdbId: 34307 };

const subtitle = (id: string) => ({
	subtitleId: id,
	version: 'NTb',
	language: 'French',
	downloadUri: `/subtitles/download/${id}`,
	completed: true
});
const season = (...ids: string[]) => ({
	episodes: ids.map((id, index) => ({
		season: 8,
		number: index + 1,
		title: '',
		show: '',
		subtitles: [subtitle(id)]
	}))
});

describe('GestdownProvider', () => {
	let provider: GestdownProvider;
	let answers: Record<string, unknown>;
	const fetchMock = vi.fn(async (input: string | URL | Request) => {
		const answer = answers[decodeURIComponent(String(input).slice(API.length))];
		if (typeof answer === 'number') return new Response('', { status: answer });
		return answer ? Response.json(answer) : new Response('Not found', { status: 404 });
	});
	const asked = () => fetchMock.mock.calls.map(([url]) => String(url).slice(API.length));

	const criteria = (series: Partial<SubtitleSearchCriteria> = {}): SubtitleSearchCriteria => ({
		title: 'An episode',
		seriesTitle: 'Shameless',
		year: 2011,
		tvdbId: 161511,
		tmdbId: 34307,
		season: 8,
		episode: 1,
		languages: ['fr'],
		...series
	});
	const found = async (series?: Partial<SubtitleSearchCriteria>) =>
		(await provider.search(criteria(series))).map((result) => [
			result.providerSubtitleId.split('/').at(-1),
			result.language
		]);

	beforeEach(() => {
		vi.stubGlobal('fetch', fetchMock);
		fetchMock.mockClear();
		answers = {};
		provider = new GestdownProvider({
			id: 'gestdown',
			name: 'Gestdown',
			implementation: 'gestdown',
			enabled: true,
			priority: 1,
			consecutiveFailures: 0,
			requestsPerMinute: 30
		});
	});
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it('takes the series of the ID, not the first of that name', async () => {
		answers = {
			'/shows/external/tvdb/161511': { shows: [US] },
			'/shows/search/Shameless': { shows: [UK, US] },
			'/shows/us/8/fr': season('right'),
			'/shows/uk/8/fr': season('wrong')
		};
		expect(await found()).toEqual([['right', 'fr']]);
	});

	it('knows the series among those of a title by either ID', async () => {
		answers = {
			'/shows/search/Shameless': { shows: [UK, { ...US, tvDbId: null }] },
			'/shows/us/8/fr': season('right')
		};
		expect(await found()).toEqual([['right', 'fr']]);
	});

	it('leaves a title alone that belongs to other series', async () => {
		answers = {
			'/shows/search/Shameless': { shows: [UK] },
			'/shows/search/Legends': { shows: [{ id: 'beast', name: 'Beast Legends' }] },
			'/shows/uk/8/fr': season('wrong'),
			'/shows/beast/8/fr': season('wrong')
		};
		expect(await found()).toEqual([]);
		expect(await found({ seriesTitle: 'Legends', tvdbId: undefined })).toEqual([]);
	});

	it('looks the original title up when that of the library is unknown', async () => {
		answers = {
			'/shows/search/IT: Welcome to Derry': { shows: [{ id: 'it', name: 'IT: Welcome to Derry' }] },
			'/shows/it/8/fr': season('right')
		};
		expect(
			await found({ seriesTitle: 'Ça : Bienvenue à Derry', originalTitle: 'IT: Welcome to Derry' })
		).toEqual([['right', 'fr']]);
	});

	it('asks once for the episodes of a season', async () => {
		answers = {
			'/shows/external/tvdb/161511': { shows: [US] },
			'/shows/us/8/fr': season('first', 'second')
		};
		expect(await found({ episode: 1 })).toEqual([['first', 'fr']]);
		expect(await found({ episode: 2 })).toEqual([['second', 'fr']]);
		expect(asked()).toEqual(['/shows/external/tvdb/161511', '/shows/us/8/fr']);
	});

	it('asks for the variants of a language by their tags', async () => {
		answers = {
			'/shows/external/tvdb/161511': { shows: [US] },
			'/shows/us/8/pt-BR': season('brazilian'),
			'/shows/us/8/es-ES': season('spanish')
		};
		expect(await found({ languages: ['pt-BR', 'es'] })).toEqual([
			['brazilian', 'pt-BR'],
			['spanish', 'es']
		]);
		// Plain Spanish first, and nothing after what had some.
		expect(asked().slice(1)).toEqual(['/shows/us/8/pt-BR', '/shows/us/8/es', '/shows/us/8/es-ES']);
	});

	it('says when the site refuses, so that it is left to rest', async () => {
		answers = { '/shows/external/tvdb/161511': { shows: [US] }, '/shows/us/8/fr': 429 };
		await expect(provider.search(criteria())).rejects.toBeInstanceOf(TooManyRequests);
		// What another language has is given all the same.
		answers['/shows/us/8/en'] = season('english');
		expect(await found({ languages: ['fr', 'en'] })).toEqual([['english', 'en']]);
	});
});
