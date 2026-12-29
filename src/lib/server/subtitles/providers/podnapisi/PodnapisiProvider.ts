/**
 * Podnapisi (slo-podnapisi.net) Provider Implementation
 *
 * The Slovenian subtitle database. Its old API host (podnapisi.net) stopped
 * publishing an address in early 2026 - the domain still exists, but its zone
 * carries no A or AAAA record - and the site itself lives on at
 * slo-podnapisi.net, serving Slovenian, Croatian and English subtitles as
 * server-rendered pages:
 *
 *   search   /podnapisi/?isci=<title>[&l=<year>]&j=<1 sl|2 hr|3 en>
 *   results  one block per subtitle, each linking to
 *            /info/p/<id>/l/<year>/i/<slug>/
 *   info     that page holds the download link and, for an episode, its
 *            season and episode in the document <title>
 *   file     /prenesi-podnapis/prenos/<hash>.zip/ - a zip holding one .srt
 *
 * A result block says nothing about which episode it belongs to, so an episode
 * search reads the first few result pages and keeps the ones whose season and
 * episode match. Those pages are cached for half an hour: every missing
 * episode of a show searches the same show, and the site's data does not
 * change between them.
 */

import { titleWords } from '#lib/utils/title-words.js';
import * as cheerio from 'cheerio';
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
import {
	TooManyRequests,
	ServiceUnavailable,
	ParseResponseError
} from '../../errors/ProviderErrors';
import { assertSubtitleFetchUrlSafe } from '../../download-safety.js';

const logger = createChildLogger({ logDomain: 'subtitles' as const });

const SITE_URL = 'https://en.slo-podnapisi.net';
const SEARCH_URL = `${SITE_URL}/podnapisi/`;

/**
 * The site's language selector: 1 Slovenian, 2 Croatian, 3 English. It serves
 * nothing else, whatever the old podnapisi.net carried.
 */
const SITE_LANGUAGES: Record<string, string> = {
	sl: '1',
	hr: '2',
	en: '3'
};

/** How many of a show's result pages an episode search reads to find its S/E. */
const MAX_EPISODE_PROBES = 12;

/** The site's data changes weekly at most; a search per episode refetches it otherwise. */
const INFO_CACHE_TTL_MS = 30 * 60 * 1000;

/** One subtitle block on a search page. */
export interface PodnapisiBlock {
	/** Absolute URL of the subtitle's info page */
	infoUrl: string;
	/** Page id from the info URL (one per subtitle) */
	id: string;
	title: string;
	year?: number;
	/** Language the block is filed under, from its flag image */
	language?: LanguageCode;
	fps?: string;
	downloads: number;
	hearingImpaired: boolean;
}

/** What a subtitle's info page says about itself. */
export interface PodnapisiInfo {
	season?: number;
	episode?: number;
	/** Absolute URL of the zip */
	zipUrl?: string;
}

const infoCache = new Map<string, { at: number; info: PodnapisiInfo }>();

/** Read the subtitle blocks of a search page. */
export function parseSearchBlocks(html: string): PodnapisiBlock[] {
	const $ = cheerio.load(html);
	const blocks: PodnapisiBlock[] = [];

	$('div.podnapisi_okno_podatki').each((_, element) => {
		const $block = $(element);
		const link = $block.find('a[href*="/info/p/"]').first();
		const href = link.attr('href');
		const label = link.text().trim();
		if (!href || !label) return;

		const id = href.match(/\/info\/p\/(\d+)/)?.[1];
		if (!id) return;

		const year = Number(label.match(/\((\d{4})\)\s*$/)?.[1]);
		const language = $block
			.find('img.podnapisi_jezik_slikca')
			.attr('src')
			?.match(/\/(sl|hr|en)\.png/)?.[1];

		blocks.push({
			infoUrl: href.startsWith('http') ? href : `${SITE_URL}${href}`,
			id,
			title: label.replace(/\s*\(\d{4}\)\s*$/, '').trim(),
			year: Number.isFinite(year) ? year : undefined,
			language: language as LanguageCode | undefined,
			fps: $block.find('.podnapisi_naslov_text_fps').text().trim() || undefined,
			downloads: Number($block.find('.podnapisi_naslov_text_prenosi').text().trim()) || 0,
			// The site marks a hearing-impaired subtitle on the info page; the
			// search block carries only quality, size and download count.
			hearingImpaired: false
		});
	});

	return blocks;
}

/**
 * Read what an info page states: its season/episode (episodes only) and the
 * download link. The download href is relative to the page, and the trailing
 * slash is part of it.
 */
export function parseInfoPage(html: string): PodnapisiInfo {
	const $ = cheerio.load(html);
	const pageTitle = $('title').text();
	const marker = pageTitle.match(/Season:\s*(\d+)\s*-\s*Episode:\s*(\d+)/i);
	const zipHref = $('a[href*="/prenos/"]').first().attr('href');

	return {
		season: marker ? Number(marker[1]) : undefined,
		episode: marker ? Number(marker[2]) : undefined,
		zipUrl: zipHref ? (zipHref.startsWith('http') ? zipHref : `${SITE_URL}${zipHref}`) : undefined
	};
}

/**
 * Title comparison: the site stores a show or film under its own title, so the
 * names have to be the same one - not "Tales Of The Walking Dead" for a search
 * for "The Walking Dead". Case, accents, punctuation and a leading article are
 * the only differences tolerated.
 */
export function titlesMatch(left: string, right: string): boolean {
	const normalise = (value: string) =>
		titleWords(
			value
				.toLowerCase()
				.normalize('NFD')
				.replace(/[\u0300-\u036f]/g, '')
				.replace(/^the\s+/, '')
		).join(' ');
	const a = normalise(left);
	const b = normalise(right);
	return a.length > 0 && a === b;
}

const REQUEST_HEADERS = {
	Accept: 'text/html,application/xhtml+xml',
	'User-Agent':
		'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36'
};

export class PodnapisiProvider extends BaseSubtitleProvider {
	protected override _capabilities: ProviderCapabilities = {
		...DEFAULT_CAPABILITIES,
		hearingImpairedVerifiable: false
	};

	get implementation(): string {
		return 'podnapisi';
	}

	get supportedLanguages(): LanguageCode[] {
		return Object.keys(SITE_LANGUAGES) as LanguageCode[];
	}

	get supportsHashSearch(): boolean {
		return false;
	}

	async search(
		criteria: SubtitleSearchCriteria,
		options?: ProviderSearchOptions
	): Promise<SubtitleSearchResult[]> {
		try {
			const wanted = criteria.seriesTitle || criteria.title;
			const isEpisode = criteria.season !== undefined && criteria.episode !== undefined;
			const results: SubtitleSearchResult[] = [];

			for (const language of criteria.languages) {
				const siteLanguage = SITE_LANGUAGES[String(language).split('-')[0]];
				if (!siteLanguage) continue;

				const params = new URLSearchParams({ isci: wanted, j: siteLanguage });
				if (criteria.year) params.set('l', String(criteria.year));

				const response = await this.fetchWithTimeout(`${SEARCH_URL}?${params.toString()}`, {
					timeout: options?.timeout || 20000,
					headers: REQUEST_HEADERS
				});

				if (!response.ok) {
					if (response.status === 429) {
						throw new TooManyRequests('podnapisi', undefined);
					}
					if (response.status >= 500) {
						throw new ServiceUnavailable('podnapisi');
					}
					logger.warn({ status: response.status, language }, '[Podnapisi] Search failed');
					continue;
				}

				const blocks = parseSearchBlocks(await response.text()).filter(
					(block) =>
						titlesMatch(block.title, wanted) &&
						(!criteria.year || !block.year || Math.abs(block.year - criteria.year) <= 1) &&
						(!block.language || block.language === language)
				);

				if (!isEpisode) {
					for (const block of blocks) {
						results.push(this.toResult(block, language, criteria));
					}
					continue;
				}

				// A block never says which episode it is: the info page does.
				for (const block of blocks.slice(0, MAX_EPISODE_PROBES)) {
					const info = await this.readInfo(block.infoUrl, options?.timeout);
					if (!info) continue;
					if (info.season !== criteria.season || info.episode !== criteria.episode) continue;
					results.push(this.toResult(block, language, criteria, info));
				}
			}

			results.sort((a, b) => (b.downloadCount || 0) - (a.downloadCount || 0));
			return results.slice(0, options?.maxResults || 25);
		} catch (error) {
			this.logError('search', error);
			throw error;
		}
	}

	async download(result: SubtitleSearchResult): Promise<Buffer> {
		try {
			const infoUrl = result.providerSubtitleId.startsWith('http')
				? result.providerSubtitleId
				: `${SITE_URL}${result.providerSubtitleId}`;

			const info = await this.readInfo(infoUrl);
			if (!info?.zipUrl) {
				throw new ParseResponseError('podnapisi', 'Download link not found on the subtitle page');
			}

			// The link is scraped from a provider page, so it is third-party data:
			// screen the URL the fetch will actually use.
			await assertSubtitleFetchUrlSafe(info.zipUrl);

			const response = await this.fetchWithTimeout(info.zipUrl, {
				timeout: 40000,
				headers: { ...REQUEST_HEADERS, Accept: 'application/zip,*/*' }
			});

			if (!response.ok) {
				if (response.status === 429) {
					throw new TooManyRequests('podnapisi', undefined);
				}
				if (response.status >= 500) {
					throw new ServiceUnavailable('podnapisi');
				}
				throw new Error(`Download failed: ${response.status}`);
			}

			return Buffer.from(await response.arrayBuffer());
		} catch (error) {
			this.logError('download', error);
			throw error;
		}
	}

	async test(): Promise<{ success: boolean; message: string; responseTime: number }> {
		const startTime = Date.now();
		try {
			const response = await this.fetchWithTimeout(SITE_URL, {
				timeout: 10000,
				headers: REQUEST_HEADERS
			});
			return {
				success: response.ok,
				message: response.ok ? 'Connection successful' : `HTTP ${response.status}`,
				responseTime: Date.now() - startTime
			};
		} catch (error) {
			return {
				success: false,
				message: error instanceof Error ? error.message : 'Connection failed',
				responseTime: Date.now() - startTime
			};
		}
	}

	/** An info page, from the cache when it was read recently. */
	private async readInfo(infoUrl: string, timeout?: number): Promise<PodnapisiInfo | null> {
		const cached = infoCache.get(infoUrl);
		if (cached && Date.now() - cached.at < INFO_CACHE_TTL_MS) return cached.info;

		try {
			const response = await this.fetchWithTimeout(infoUrl, {
				timeout: timeout || 20000,
				headers: REQUEST_HEADERS
			});
			if (!response.ok) return null;

			const info = parseInfoPage(await response.text());
			infoCache.set(infoUrl, { at: Date.now(), info });
			return info;
		} catch (error) {
			logger.debug(
				{ infoUrl, error: error instanceof Error ? error.message : String(error) },
				'[Podnapisi] Could not read a subtitle page'
			);
			return null;
		}
	}

	private toResult(
		block: PodnapisiBlock,
		language: LanguageCode,
		criteria: SubtitleSearchCriteria,
		info?: PodnapisiInfo
	): SubtitleSearchResult {
		const isEpisode = info?.season !== undefined && info.episode !== undefined;
		return {
			providerId: this.id,
			providerName: this.name,
			providerSubtitleId: block.infoUrl,
			language,
			title: block.title,
			// An episode's block has no release name of its own; its season and
			// episode are what the row is filed by, and what the wrong-episode
			// guard downstream reads.
			releaseName: isEpisode
				? `S${String(info.season).padStart(2, '0')}E${String(info.episode).padStart(2, '0')}`
				: undefined,
			fileName: undefined,
			isForced: false,
			isHearingImpaired: block.hearingImpaired,
			format: 'srt',
			isHashMatch: false,
			matchScore: this.score(block, criteria),
			downloadCount: block.downloads
		};
	}

	/** Title, year and popularity, on the same 0-100 scale as the other providers. */
	private score(block: PodnapisiBlock, criteria: SubtitleSearchCriteria): number {
		let score = 50;
		if (titlesMatch(block.title, criteria.title)) score += 20;
		if (criteria.year && block.year && Math.abs(block.year - criteria.year) <= 1) score += 15;
		if (block.downloads > 0) score += Math.min(10, Math.round(Math.log10(block.downloads) * 4));
		return Math.min(100, score);
	}
}
