/**
 * Unit tests for OpenSubtitlesProvider authentication fix.
 *
 * Validates that search() and download() correctly authenticate before
 * making API requests when username+password credentials are provided.
 * (Bug #180: token was never set for search/download, only for test())
 *
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { OpenSubtitlesProvider } from './OpenSubtitlesProvider';
import type { SubtitleProviderConfig } from '../../types';
import { ServiceUnavailable, TooManyRequests } from '../../errors/ProviderErrors';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeConfig(overrides: Partial<SubtitleProviderConfig> = {}): SubtitleProviderConfig {
	return {
		id: 'test-opensubtitles',
		name: 'Test OpenSubtitles',
		implementation: 'opensubtitles',
		enabled: true,
		priority: 1,
		consecutiveFailures: 0,
		requestsPerMinute: 30,
		apiKey: 'test-api-key',
		...overrides
	};
}

/** Minimal valid search response */
const SEARCH_RESPONSE = {
	total_count: 1,
	data: [
		{
			id: '1',
			type: 'subtitle',
			attributes: {
				subtitle_id: '1',
				language: 'en',
				release: 'Inception.2010.BluRay',
				url: 'https://opensubtitles.com/1',
				files: [{ file_id: 123, file_name: 'Inception.srt' }],
				feature_details: { title: 'Inception', movie_name: 'Inception' },
				moviehash_match: false,
				hearing_impaired: false,
				foreign_parts_only: false,
				from_trusted: true,
				hd: true,
				download_count: 50000,
				ratings: 8,
				upload_date: '2010-01-01',
				uploader: { name: 'TestUploader' }
			}
		}
	]
};

/** Minimal valid download response */
const DOWNLOAD_RESPONSE = {
	link: 'https://dl.opensubtitles.com/file.srt',
	remaining: 19
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('OpenSubtitlesProvider - sign-in', () => {
	const credentials = { username: 'user', password: 'pass' };
	const search = { title: 'Inception', year: 2010, languages: ['en'] };

	function serve(login: () => Response) {
		const provider = new OpenSubtitlesProvider(makeConfig(credentials));
		const fetch = vi
			.spyOn(provider, 'fetchWithTimeout')
			.mockImplementation(async (url) =>
				url.includes('/login') ? login() : Response.json(SEARCH_RESPONSE)
			);
		const logins = () => fetch.mock.calls.filter(([url]) => url.includes('/login')).length;
		return { provider, logins };
	}

	const accepted = () =>
		Response.json({ token: 'jwt', user: { allowed_downloads: 20, vip: false } });

	it('signs in once for searches that start together', async () => {
		const { provider, logins } = serve(accepted);

		await Promise.all([provider.search(search), provider.search(search), provider.search(search)]);

		expect(logins()).toBe(1);
	});

	it('signs in again after a sign-in that failed', async () => {
		let refused = true;
		const { provider, logins } = serve(() =>
			refused ? new Response('busy', { status: 503 }) : accepted()
		);

		await expect(provider.search(search)).rejects.toThrow(ServiceUnavailable);
		refused = false;

		await expect(provider.search(search)).resolves.toHaveLength(1);
		expect(logins()).toBe(2);
	});

	it('reports a sign-in made too often as a rate limit', async () => {
		const { provider } = serve(
			() => new Response('1 req/sec per IP', { status: 429, headers: { 'Retry-After': '7' } })
		);

		const error = await provider.search(search).catch((e) => e);

		expect(error).toBeInstanceOf(TooManyRequests);
		expect(error.retryAfter).toBe(7);
	});
});

describe('OpenSubtitlesProvider - authentication (Bug #180)', () => {
	beforeEach(() => {
		vi.restoreAllMocks();
	});

	it('should send Authorization header on search() when username+password provided', async () => {
		const config = makeConfig({ username: 'user', password: 'pass' });
		const provider = new OpenSubtitlesProvider(config);

		// Track all fetch calls
		const fetchCalls: { url: string; headers: Record<string, string> }[] = [];

		vi.spyOn(provider, 'fetchWithTimeout').mockImplementation(
			async (url: string, options: RequestInit & { timeout?: number } = {}) => {
				const headers = (options?.headers ?? {}) as Record<string, string>;
				fetchCalls.push({ url, headers });

				if (url.includes('/login')) {
					return {
						ok: true,
						json: async () => ({
							token: 'jwt-token-123',
							base_url: 'https://api.opensubtitles.com/api/v1',
							user: { allowed_downloads: 20, vip: false }
						})
					} as Response;
				}

				return {
					ok: true,
					json: async () => SEARCH_RESPONSE
				} as Response;
			}
		);

		await provider.search({ title: 'Inception', year: 2010, languages: ['en'] });

		const loginCall = fetchCalls.find((c) => c.url.includes('/login'));
		const searchCall = fetchCalls.find((c) => c.url.includes('/subtitles'));

		expect(loginCall).toBeDefined();
		expect(searchCall).toBeDefined();
		expect(searchCall!.headers['Authorization']).toBe('Bearer jwt-token-123');
	});

	it('should NOT send Authorization header on search() when only API key provided', async () => {
		const config = makeConfig(); // no username/password
		const provider = new OpenSubtitlesProvider(config);

		const fetchCalls: { url: string; headers: Record<string, string> }[] = [];

		vi.spyOn(provider, 'fetchWithTimeout').mockImplementation(
			async (url: string, options: RequestInit & { timeout?: number } = {}) => {
				fetchCalls.push({ url, headers: (options?.headers ?? {}) as Record<string, string> });
				return { ok: true, json: async () => SEARCH_RESPONSE } as Response;
			}
		);

		await provider.search({ title: 'Inception', year: 2010, languages: ['en'] });

		const searchCall = fetchCalls.find((c) => c.url.includes('/subtitles'));
		expect(searchCall).toBeDefined();
		expect(searchCall!.headers['Authorization']).toBeUndefined();
		// Only the Api-Key header should be present
		expect(searchCall!.headers['Api-Key']).toBe('test-api-key');
	});

	it('should send Authorization header on download() when username+password provided', async () => {
		const config = makeConfig({ username: 'user', password: 'pass' });
		const provider = new OpenSubtitlesProvider(config);

		const fetchCalls: { url: string; headers: Record<string, string> }[] = [];

		vi.spyOn(provider, 'fetchWithTimeout').mockImplementation(
			async (url: string, options: RequestInit & { timeout?: number } = {}) => {
				fetchCalls.push({ url, headers: (options?.headers ?? {}) as Record<string, string> });

				if (url.includes('/login')) {
					return {
						ok: true,
						json: async () => ({
							token: 'jwt-token-456',
							base_url: 'https://api.opensubtitles.com/api/v1',
							user: { allowed_downloads: 20, vip: false }
						})
					} as Response;
				}
				if (url.includes('/download')) {
					return { ok: true, json: async () => DOWNLOAD_RESPONSE } as Response;
				}
				return {
					ok: true,
					arrayBuffer: async () => new ArrayBuffer(8)
				} as Response;
			}
		);

		await provider.download({
			providerId: 'test-opensubtitles',
			providerName: 'OpenSubtitles',
			providerSubtitleId: '123',
			language: 'en',
			title: 'Inception',
			releaseName: 'Inception.BluRay',
			isForced: false,
			isHearingImpaired: false,
			format: 'srt',
			isHashMatch: false,
			matchScore: 80,
			scoreBreakdown: {
				hashMatch: 0,
				titleMatch: 50,
				yearMatch: 20,
				releaseGroupMatch: 0,
				sourceMatch: 10,
				codecMatch: 0,
				hiPenalty: 0,
				forcedBonus: 0
			}
		});

		const downloadCall = fetchCalls.find((c) => c.url.includes('/download'));
		expect(downloadCall).toBeDefined();
		expect(downloadCall!.headers['Authorization']).toBe('Bearer jwt-token-456');
	});

	it('normalizes a VIP base_url returned as a bare hostname', async () => {
		// OpenSubtitles.com returns base_url as a bare hostname for VIP
		// accounts (e.g. "vip-api.opensubtitles.com") instead of a full URL -
		// no scheme, no /api/v1 path. Used as-is this breaks every request
		// after login with "Failed to parse URL from vip-api.opensubtitles.com/...".
		const config = makeConfig({ username: 'vip-user', password: 'pass' });
		const provider = new OpenSubtitlesProvider(config);

		const fetchCalls: { url: string }[] = [];

		vi.spyOn(provider, 'fetchWithTimeout').mockImplementation(async (url: string) => {
			fetchCalls.push({ url });

			if (url.includes('/login')) {
				return {
					ok: true,
					json: async () => ({
						token: 'vip-token',
						base_url: 'vip-api.opensubtitles.com',
						user: { allowed_downloads: 1000, vip: true }
					})
				} as Response;
			}

			return { ok: true, json: async () => SEARCH_RESPONSE } as Response;
		});

		await provider.search({ title: 'Inception', year: 2010, languages: ['en'] });

		const searchCall = fetchCalls.find((c) => c.url.includes('query='));
		expect(searchCall).toBeDefined();
		expect(searchCall!.url.startsWith('https://vip-api.opensubtitles.com/api/v1/')).toBe(true);
	});

	it('should cache token and not re-authenticate on repeated calls', async () => {
		const config = makeConfig({ username: 'user', password: 'pass' });
		const provider = new OpenSubtitlesProvider(config);

		let loginCount = 0;

		vi.spyOn(provider, 'fetchWithTimeout').mockImplementation(async (url: string) => {
			if (url.includes('/login')) {
				loginCount++;
				return {
					ok: true,
					json: async () => ({
						token: 'cached-token',
						base_url: 'https://api.opensubtitles.com/api/v1',
						user: { allowed_downloads: 20, vip: false }
					})
				} as Response;
			}
			return { ok: true, json: async () => SEARCH_RESPONSE } as Response;
		});

		await provider.search({ title: 'Inception', year: 2010, languages: ['en'] });
		await provider.search({ title: 'Inception', year: 2010, languages: ['en'] });

		// Login should only be called once - token is cached for 23h
		expect(loginCount).toBe(1);
	});

	describe('a session that ended early', () => {
		/** Every token up to `revoked` is refused; each sign-in hands out the next one. */
		function sessions(provider: OpenSubtitlesProvider, revoked: number) {
			const calls = { login: 0, search: 0 };
			vi.spyOn(provider, 'fetchWithTimeout').mockImplementation(
				async (url: string, options: RequestInit & { timeout?: number } = {}) => {
					if (url.includes('/login')) {
						calls.login++;
						return {
							ok: true,
							json: async () => ({
								token: `token-${calls.login}`,
								base_url: 'api.opensubtitles.com',
								user: { allowed_downloads: 20, vip: false }
							})
						} as Response;
					}
					calls.search++;
					const { Authorization } = options.headers as Record<string, string>;
					if (Number(Authorization.split('-')[1]) <= revoked) {
						return {
							ok: false,
							status: 401,
							text: async () => '{"error_code":"invalid_token"}'
						} as Response;
					}
					return { ok: true, json: async () => SEARCH_RESPONSE } as Response;
				}
			);
			return calls;
		}
		const search = { title: 'Inception', year: 2010, languages: ['en'] };

		it('signs in again and makes the request once more', async () => {
			const provider = new OpenSubtitlesProvider(
				makeConfig({ username: 'user', password: 'pass' })
			);
			const calls = sessions(provider, 1);

			await expect(provider.search(search)).resolves.toHaveLength(1);
			expect(calls).toEqual({ login: 2, search: 2 });
		});

		it('fails when the new token is refused as well', async () => {
			const provider = new OpenSubtitlesProvider(
				makeConfig({ username: 'user', password: 'pass' })
			);
			const calls = sessions(provider, 99);

			await expect(provider.search(search)).rejects.toThrow('invalid_token');
			expect(calls).toEqual({ login: 2, search: 2 });
		});
	});
});

describe('OpenSubtitlesProvider - results listed under another title', () => {
	const movie = {
		title: 'Jurassic World: Fallen Kingdom',
		year: 2018,
		tmdbId: 351286,
		imdbId: 'tt4881806',
		languages: ['en']
	};
	const episode = {
		title: 'Breaking Bad',
		tmdbId: 1396,
		imdbId: 'tt0903747',
		season: 1,
		episode: 2,
		languages: ['en']
	};

	async function search(
		criteria: typeof movie | typeof episode,
		feature: Record<string, unknown>,
		hashMatch = true
	) {
		const provider = new OpenSubtitlesProvider(makeConfig());
		const [item] = SEARCH_RESPONSE.data;
		vi.spyOn(provider, 'fetchWithTimeout').mockResolvedValue(
			Response.json({
				total_count: 1,
				data: [
					{
						...item,
						attributes: {
							...item.attributes,
							moviehash_match: hashMatch,
							feature_details: { title: 'Listed title', ...feature }
						}
					}
				]
			})
		);
		return provider.search(criteria);
	}

	it('skips a hash match listed under another movie', async () => {
		expect(await search(movie, { tmdb_id: 447200, imdb_id: 5758778 })).toHaveLength(0);
	});

	it('keeps a hash match listed under the requested movie', async () => {
		const results = await search(movie, { tmdb_id: 351286, imdb_id: 4881806 });

		expect(results).toHaveLength(1);
		expect(results[0].isHashMatch).toBe(true);
	});

	it('keeps a result when one of its IDs is the requested one', async () => {
		expect(await search(movie, { tmdb_id: 1, imdb_id: 4881806 })).toHaveLength(1);
	});

	it.each([{}, { tmdb_id: null, imdb_id: null }, { tmdb_id: 0, imdb_id: 0 }])(
		'keeps a result without IDs to compare: %j',
		async (feature) => {
			expect(await search(movie, feature)).toHaveLength(1);
		}
	);

	it('compares the only ID that both sides have', async () => {
		expect(await search(movie, { imdb_id: 5758778 })).toHaveLength(0);
		expect(await search(movie, { imdb_id: 4881806 })).toHaveLength(1);
	});

	it('compares an episode by its series', async () => {
		const ids = { tmdb_id: 62086, imdb_id: 1054724 };

		expect(
			await search(episode, { ...ids, parent_tmdb_id: 1396, parent_imdb_id: 903747 })
		).toHaveLength(1);
		expect(
			await search(episode, { ...ids, parent_tmdb_id: 60059, parent_imdb_id: 3032476 })
		).toHaveLength(0);
		expect(await search(episode, ids)).toHaveLength(1);
	});
});
