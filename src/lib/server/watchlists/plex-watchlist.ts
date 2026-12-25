/** Reads the watchlist kept in a Plex account. */

import { getPlexClientIdentifier } from '#lib/server/identity/providers/plexTv.js';
import { WatchlistAuthError, type WatchlistEntry } from './types.js';

const DISCOVER = 'https://discover.provider.plex.tv';
const REQUEST_TIMEOUT_MS = 20_000;
const PAGE_SIZE = 100;
const MAX_PAGES = 200;

interface PlexTitle {
	ratingKey: string;
	type: string;
	title: string;
	year?: number;
	Guid?: { id: string }[];
}

interface PlexContainer {
	MediaContainer?: { totalSize?: number; Metadata?: PlexTitle[] };
}

async function get(path: string, params: Record<string, string>, token: string) {
	const query = new URLSearchParams(params);
	const response = await fetch(`${DISCOVER}${path}?${query}`, {
		headers: {
			Accept: 'application/json',
			'X-Plex-Token': token,
			'X-Plex-Client-Identifier': await getPlexClientIdentifier()
		},
		// The token must not follow a redirect to another host.
		redirect: 'error',
		signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
	});
	if (response.status === 401 || response.status === 403) throw new WatchlistAuthError();
	if (!response.ok) throw new Error(`Plex returned ${response.status}`);
	return ((await response.json()) as PlexContainer).MediaContainer ?? {};
}

function tmdbIdOf(title: PlexTitle | undefined): number | undefined {
	const guid = title?.Guid?.find(({ id }) => id.startsWith('tmdb://'))?.id;
	return Number(guid?.slice('tmdb://'.length)) || undefined;
}

export async function getPlexWatchlist(token: string): Promise<WatchlistEntry[]> {
	const entries: WatchlistEntry[] = [];
	for (let page = 0, seen = 0; page < MAX_PAGES; page++) {
		const container = await get(
			'/library/sections/watchlist/all',
			{
				includeGuids: '1',
				'X-Plex-Container-Start': String(seen),
				'X-Plex-Container-Size': String(PAGE_SIZE)
			},
			token
		);
		// Without the total, a first page would pass for the whole list, and the rest
		// for titles that were taken off it.
		if (typeof container.totalSize !== 'number') {
			throw new Error('Plex did not say how long the watchlist is');
		}
		const titles = container.Metadata ?? [];
		seen += titles.length;
		for (const title of titles) {
			if (title.type !== 'movie' && title.type !== 'show') continue;
			entries.push({
				key: title.ratingKey,
				mediaType: title.type === 'movie' ? 'movie' : 'series',
				title: title.title,
				year: title.year,
				tmdbId: tmdbIdOf(title)
			});
		}
		if (titles.length === 0 || seen >= container.totalSize) break;
	}
	return entries;
}

/** Plex may leave the ids out of the list; the page of the title has them. */
export async function getPlexTmdbId(token: string, key: string): Promise<number | undefined> {
	const container = await get(`/library/metadata/${encodeURIComponent(key)}`, {}, token);
	return tmdbIdOf(container.Metadata?.[0]);
}
