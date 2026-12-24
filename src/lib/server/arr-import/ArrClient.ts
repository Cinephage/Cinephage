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
}

export interface ArrMovie extends ArrTitle {
	minimumAvailability?: string;
}

export interface ArrSeries extends ArrTitle {
	tvdbId?: number;
	seriesType?: string;
	seasonFolder?: boolean;
	monitorNewItems?: string;
}

export interface ArrEpisode {
	seasonNumber: number;
	episodeNumber: number;
	monitored: boolean;
}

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

	rootFolders = () => this.list<{ path: string }>('rootfolder');
	downloadClients = () => this.list<ArrDownloadClient>('downloadclient');
	pathMappings = () => this.list<ArrPathMapping>('remotepathmapping');
	profiles = () => this.list<ArrProfile>('qualityprofile');
	formats = () => this.list<ArrFormat>('customformat');
	languages = () => this.list<{ id: number; name: string }>('language');
	movies = () => this.list<ArrMovie>('movie');
	series = () => this.list<ArrSeries>('series');
	episodes = (seriesId: number) => this.list<ArrEpisode>(`episode?seriesId=${seriesId}`);
}

async function request<T>(base: string, apiKey: string, path: string): Promise<T> {
	const fail = (message: string) => new ExternalServiceError('Radarr/Sonarr', message);
	const response = await fetch(`${base}/api/v3/${path}`, {
		headers: { 'X-Api-Key': apiKey, Accept: 'application/json' },
		// The list of movies of a large library is slow to build.
		signal: AbortSignal.timeout(60_000)
	}).catch(() => {
		throw fail('The app does not answer. Check its address.');
	});
	if (response.status === 401 || response.status === 403) {
		throw fail('The app refused the API key.');
	}
	if (!response.ok) throw fail(`The app answered with an error (HTTP ${response.status}).`);
	return response.json().catch(() => {
		throw fail('The app did not answer as Radarr or Sonarr would. Check its address.');
	}) as Promise<T>;
}
