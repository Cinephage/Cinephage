/**
 * Addic7ed.com Provider Implementation
 *
 * Addic7ed specializes in TV show subtitles with high-quality translations.
 * Uses HTML scraping with authentication support.
 */

import {
	BaseSubtitleProvider,
	DEFAULT_CAPABILITIES,
	type ProviderCapabilities
} from '../BaseProvider';
import type {
	SubtitleSearchCriteria,
	SubtitleSearchResult,
	ProviderSearchOptions,
	LanguageCode
} from '../../types';
import { createChildLogger } from '#lib/logging/index.js';

const logger = createChildLogger({ logDomain: 'subtitles' as const });
import {
	TooManyRequests,
	DownloadLimitExceeded,
	ServiceUnavailable,
	AuthenticationError
} from '../../errors/ProviderErrors';
import { languageSatisfies } from '../../requirement-matcher';
import { findShowByName, showTitles } from '../show-name';
import {
	ADDIC7ED_LANGUAGES,
	parseEpisodeLinks,
	parseEpisodePage,
	type EpisodeLink,
	type EpisodeName,
	type EpisodePage,
	type EpisodeSubtitle
} from './pages';

const BASE_URL = 'https://www.addic7ed.com';

export class Addic7edProvider extends BaseSubtitleProvider {
	// Parses isHi per search result.
	protected override _capabilities: ProviderCapabilities = {
		...DEFAULT_CAPABILITIES,
		hearingImpairedVerifiable: true
	};
	private cookies: string = '';

	get implementation(): string {
		return 'addic7ed';
	}

	get supportedLanguages(): LanguageCode[] {
		return [...new Set(Object.values(ADDIC7ED_LANGUAGES))];
	}

	get supportsHashSearch(): boolean {
		return false;
	}

	/**
	 * Check if this is a TV show search (Addic7ed is TV-only)
	 */
	canSearch(criteria: SubtitleSearchCriteria): boolean {
		// Addic7ed only supports TV shows, and has no packs of a season
		if (criteria.season === undefined || criteria.episode === undefined) {
			return false;
		}
		return super.canSearch(criteria);
	}

	/**
	 * Search for subtitles on Addic7ed
	 */
	async search(
		criteria: SubtitleSearchCriteria,
		options?: ProviderSearchOptions
	): Promise<SubtitleSearchResult[]> {
		if (criteria.season === undefined || criteria.episode === undefined) {
			return [];
		}

		try {
			const page = await this.findEpisode(criteria, options?.timeout);
			const label = `S${String(criteria.season).padStart(2, '0')}E${String(criteria.episode).padStart(2, '0')}`;

			const results = (page?.subtitles ?? [])
				.filter(({ language }) =>
					criteria.languages.some((wanted) => languageSatisfies(language, wanted))
				)
				.map((item): SubtitleSearchResult => ({
					providerId: this.id,
					providerName: this.name,
					providerSubtitleId: item.downloadPath,

					language: item.language,
					title: `${criteria.seriesTitle || criteria.title} ${label}`,
					releaseName: item.version,

					isForced: false,
					isHearingImpaired: item.isHearingImpaired,
					format: 'srt',

					isHashMatch: false,
					matchScore: this.calculateScore(item),

					downloadCount: item.downloads,
					uploader: item.uploader
				}));

			this.logSearch(criteria, results.length);
			return results;
		} catch (error) {
			this.logError('search', error);
			throw error;
		}
	}

	/**
	 * The page of the episode. A search for "Fallout 02x08" leads straight to it when
	 * nothing else answers to that, else to a list of the episodes that do.
	 */
	private async findEpisode(
		criteria: SubtitleSearchCriteria,
		timeout?: number
	): Promise<EpisodePage | null> {
		const { season, episode } = criteria;
		const isWanted = (found: EpisodeName) => found.season === season && found.episode === episode;
		const number = `${String(season).padStart(2, '0')}x${String(episode).padStart(2, '0')}`;

		for (const title of showTitles(criteria)) {
			const query = encodeURIComponent(`${title} ${number}`);
			const html = await this.fetchPage(`/search.php?search=${query}&Submit=Search`, timeout);
			const page = parseEpisodePage(html);
			if (page) {
				if (isWanted(page) && (await findShowByName([page.show], criteria)) === 0) return page;
				continue;
			}

			const links = new Map<string, EpisodeLink>();
			for (const link of parseEpisodeLinks(html)) {
				if (isWanted(link)) links.set(link.show, link);
			}
			const shows = [...links.keys()];
			const link = links.get(shows[await findShowByName(shows, criteria)]);
			if (link) return parseEpisodePage(await this.fetchPage(link.path, timeout));
		}
		return null;
	}

	private async fetchPage(path: string, timeout?: number): Promise<string> {
		const response = await this.makeRequest(`${BASE_URL}${path}`, timeout);
		if (!response.ok) throw new Error(`Addic7ed returned ${response.status}`);
		return response.text();
	}

	/**
	 * Download a subtitle file
	 */
	async download(result: SubtitleSearchResult): Promise<Buffer> {
		try {
			const downloadUrl = `${BASE_URL}${result.providerSubtitleId}`;

			const response = await this.makeRequest(downloadUrl, 30000);
			if (!response.ok) {
				throw new Error(`Download failed: ${response.status}`);
			}

			// Check for download limit message
			const contentType = response.headers.get('content-type') || '';
			if (contentType.includes('text/html')) {
				const html = await response.text();
				if (html.includes('Daily Download count exceeded')) {
					throw new DownloadLimitExceeded('addic7ed');
				}
				throw new Error('Received HTML instead of subtitle file');
			}

			return Buffer.from(await response.arrayBuffer());
		} catch (error) {
			this.logError('download', error);
			throw error;
		}
	}

	/**
	 * Test provider connectivity
	 */
	async test(): Promise<{ success: boolean; message: string; responseTime: number }> {
		const startTime = Date.now();
		try {
			const response = await this.makeRequest(BASE_URL, 10000);
			if (!response.ok) {
				throw new Error(`Site returned ${response.status}`);
			}

			const responseTime = Date.now() - startTime;
			logger.info('[Addic7ed] Provider test successful');
			return { success: true, message: 'Connection successful', responseTime };
		} catch (error) {
			const responseTime = Date.now() - startTime;
			this.logError('test', error);
			return {
				success: false,
				message: error instanceof Error ? error.message : 'Unknown error',
				responseTime
			};
		}
	}

	/**
	 * Make an authenticated request
	 */
	private async makeRequest(url: string, timeout: number = 15000): Promise<Response> {
		const headers: Record<string, string> = {
			'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
			Accept: 'text/html,application/xhtml+xml,*/*',
			'Accept-Language': 'en-US,en;q=0.9',
			Referer: BASE_URL
		};

		// Add authentication cookies if we have credentials
		if (this.config.username && this.config.password && !this.cookies) {
			await this.authenticate();
		}

		if (this.cookies) {
			headers['Cookie'] = this.cookies;
		}

		const response = await this.fetchWithTimeout(url, { headers, timeout });

		// Check for common error statuses and throw typed errors
		if (!response.ok) {
			if (response.status === 429) {
				const retryAfter = response.headers.get('retry-after');
				throw new TooManyRequests('addic7ed', retryAfter ? parseInt(retryAfter) : undefined);
			}
			if (response.status === 401 || response.status === 403) {
				throw new AuthenticationError('addic7ed', 'Invalid credentials or session expired');
			}
			if (response.status >= 500) {
				throw new ServiceUnavailable('addic7ed');
			}
		}

		return response;
	}

	/**
	 * Authenticate with Addic7ed
	 */
	private async authenticate(): Promise<void> {
		if (!this.config.username || !this.config.password) {
			return;
		}

		try {
			const formData = new URLSearchParams({
				username: this.config.username,
				password: this.config.password,
				Submit: 'Log in',
				remember: '1'
			});

			const response = await this.fetchWithTimeout(`${BASE_URL}/dologin.php`, {
				method: 'POST',
				headers: {
					'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
					'Content-Type': 'application/x-www-form-urlencoded',
					Referer: `${BASE_URL}/login.php`
				},
				body: formData.toString(),
				timeout: 15000
			});

			// Extract cookies
			const setCookie = response.headers.get('set-cookie');
			if (setCookie) {
				this.cookies = setCookie
					.split(',')
					.map((c) => c.split(';')[0])
					.join('; ');
			}

			logger.debug('[Addic7ed] Authentication completed');
		} catch (error) {
			logger.warn(
				{
					error: error instanceof Error ? error.message : String(error)
				},
				'[Addic7ed] Authentication failed'
			);
		}
	}

	/**
	 * Calculate match score
	 */
	private calculateScore(item: EpisodeSubtitle): number {
		let score = 50; // Base score for title/episode match

		// Version/release info bonus
		if (item.version) {
			score += 15;
		}

		// Popularity bonus
		if (item.downloads) {
			score += Math.min(item.downloads / 50, 20);
		}

		return Math.round(score);
	}
}
