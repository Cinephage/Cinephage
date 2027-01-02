/** Reads the API (v3) of a Radarr or a Sonarr. Never writes to it. */

import { ExternalServiceError } from '#lib/errors/index.js';
import type { ArrApp, ArrConnection } from '#lib/shared/arr-import.js';

export interface ArrField {
	name: string;
	value?: unknown;
}

export interface ArrQuality {
	id: number;
	name: string;
	source: string;
	resolution: number;
	/** Radarr only. */
	modifier?: string;
}

export interface ArrProfileItem {
	quality?: ArrQuality;
	/** A group of qualities that count as the same. */
	items?: ArrProfileItem[];
	id?: number;
	allowed: boolean;
}

export interface ArrProfile {
	id: number;
	name: string;
	upgradeAllowed: boolean;
	/** The id of a quality, or of a group of them. */
	cutoff: number;
	/** The worst quality first. */
	items: ArrProfileItem[];
	minFormatScore: number;
	cutoffFormatScore: number;
	minUpgradeFormatScore?: number;
	formatItems: { format: number; name: string; score: number }[];
}

export interface ArrFormatSpecification {
	name: string;
	implementation: string;
	negate: boolean;
	required: boolean;
	fields: ArrField[];
}

export interface ArrFormat {
	id: number;
	name: string;
	specifications: ArrFormatSpecification[];
}

export interface ArrDownloadClient {
	id: number;
	name: string;
	enable: boolean;
	priority: number;
	implementation: string;
	fields: ArrField[];
}

export interface ArrPathMapping {
	host: string;
	remotePath: string;
	localPath: string;
}

interface ArrTitle {
	id: number;
	title: string;
	path: string;
	qualityProfileId: number;
	monitored: boolean;
	tmdbId?: number;
	tags?: number[];
}

export interface ArrMovie extends ArrTitle {
	minimumAvailability?: string;
	hasFile?: boolean;
}

export interface ArrSeries extends ArrTitle {
	tvdbId?: number;
	seriesType?: string;
	seasonFolder?: boolean;
	monitorNewItems?: string;
	seasons?: { seasonNumber: number; monitored?: boolean }[];
	statistics?: { episodeFileCount?: number };
}

export interface ArrEpisode {
	seasonNumber: number;
	episodeNumber: number;
	/** The day it aired, as YYYY-MM-DD; missing while Sonarr does not know it. */
	airDate?: string | null;
	hasFile?: boolean;
	monitored: boolean;
}

export interface ArrNaming {
	renameMovies?: boolean;
	renameEpisodes?: boolean;
	replaceIllegalCharacters?: boolean;
	/** A name in Radarr, a number in Sonarr. */
	colonReplacementFormat?: string | number;
	customColonReplacementFormat?: string | null;
	standardMovieFormat?: string | null;
	movieFolderFormat?: string | null;
	multiEpisodeStyle?: number;
	standardEpisodeFormat?: string | null;
	dailyEpisodeFormat?: string | null;
	animeEpisodeFormat?: string | null;
	seriesFolderFormat?: string | null;
	seasonFolderFormat?: string | null;
	specialsFolderFormat?: string | null;
}

export interface ArrDelayProfile {
	id: number;
	enableUsenet: boolean;
	enableTorrent: boolean;
	preferredProtocol: string;
	usenetDelay: number;
	torrentDelay: number;
	bypassIfHighestQuality: boolean;
	bypassIfAboveCustomFormatScore?: boolean;
	minimumCustomFormatScore?: number;
	order: number;
	/** Empty for the profile that goes for everything. */
	tags?: number[] | null;
}

export interface ArrTag {
	id: number;
	label: string;
}

export interface ArrBlock {
	movieId?: number;
	seriesId?: number;
	sourceTitle?: string | null;
	quality?: { quality?: ArrQuality };
	date: string;
	protocol?: string;
	indexer?: string | null;
	message?: string | null;
}

const BLOCKS_PER_PAGE = 1000;

export class ArrClient {
	private constructor(
		private readonly base: string,
		private readonly apiKey: string,
		readonly app: ArrApp,
		readonly version: string
	) {}

	/** Finds out which of the two apps answers. */
	static async connect({ url, apiKey }: ArrConnection): Promise<ArrClient> {
		const base = url.replace(/\/+$/, '');
		const status = await request<{ appName?: string; version?: string }>(
			base,
			apiKey,
			'system/status'
		);
		const app = status.appName?.toLowerCase();
		if (app !== 'radarr' && app !== 'sonarr') {
			throw new ExternalServiceError('Radarr/Sonarr', 'Neither Radarr nor Sonarr answers there');
		}
		return new ArrClient(base, apiKey, app, status.version ?? '');
	}

	private list<T>(path: string): Promise<T[]> {
		return request<T[]>(this.base, this.apiKey, path);
	}

	/** For what older versions of the apps do not have. */
	private optional<T>(path: string, missing: T): Promise<T> {
		return request<T>(this.base, this.apiKey, path, missing);
	}

	rootFolders = () => this.list<{ path: string }>('rootfolder');
	downloadClients = () => this.list<ArrDownloadClient>('downloadclient');
	pathMappings = () => this.list<ArrPathMapping>('remotepathmapping');
	profiles = () => this.list<ArrProfile>('qualityprofile');
	formats = () => this.list<ArrFormat>('customformat');
	languages = () => this.list<{ id: number; name: string }>('language');
	movies = () => this.list<ArrMovie>('movie');
	series = () => this.list<ArrSeries>('series');
	tags = () => this.list<ArrTag>('tag');
	naming = () => this.optional<ArrNaming>('config/naming', {});
	delayProfiles = () => this.optional<ArrDelayProfile[]>('delayprofile', []);

	async blocklist(): Promise<ArrBlock[]> {
		const blocks: ArrBlock[] = [];
		for (let page = 1; ; page += 1) {
			const { records, totalRecords } = await this.optional<{
				records: ArrBlock[];
				totalRecords: number;
			}>(
				// The oldest first: what gets blocked meanwhile does not move the pages.
				`blocklist?page=${page}&pageSize=${BLOCKS_PER_PAGE}&sortKey=date&sortDirection=ascending`,
				{ records: [], totalRecords: 0 }
			);
			blocks.push(...records);
			if (records.length === 0 || blocks.length >= totalRecords) return blocks;
		}
	}

	episodes = (seriesId: number) => this.list<ArrEpisode>(`episode?seriesId=${seriesId}`);
}

async function request<T>(
	base: string,
	apiKey: string,
	path: string,
	/** What to answer when the app has no such path. */
	missing?: T
): Promise<T> {
	const fail = (message: string) => new ExternalServiceError('Radarr/Sonarr', message);
	const url = `${base}/api/v3/${path}`;
	const response = await fetch(url, {
		headers: { 'X-Api-Key': apiKey, Accept: 'application/json' },
		// The key must not follow a redirect to another host.
		redirect: 'manual',
		// The list of movies of a large library is slow to build.
		signal: AbortSignal.timeout(60_000)
	}).catch(() => {
		throw fail('The app does not answer. Check its address.');
	});
	const location = response.headers.get('Location');
	if (response.status >= 300 && response.status < 400 && location) {
		// A missing URL base, or http for https: say what to type instead.
		const [address] = new URL(location, url).href.split('/api/v3/');
		throw fail(`This address leads to ${address}. If that is the app, enter that address.`);
	}
	if (response.status === 401 || response.status === 403) {
		throw fail('The app refused the API key.');
	}
	if (response.status === 404 && missing !== undefined) return missing;
	if (!response.ok) throw fail(`The app answered with an error (HTTP ${response.status}).`);
	return response.json().catch(() => {
		throw fail('The app did not answer as Radarr or Sonarr would. Check its address.');
	}) as Promise<T>;
}
