/**
 * Trakt List Provider
 *
 * Fetches a public Trakt list or a public watchlist through the Trakt API, with
 * the client ID set in the metadata provider settings.
 */
import type { SmartListMediaType } from '#lib/server/smartlists/types.js';
import { getTraktApp, TraktClient, TraktError } from '#lib/server/trakt/TraktClient.js';
import type { ExternalListProvider, ExternalListResult, TraktListConfig } from './types.js';

/** Trakt usernames and list slugs. Anything else could change the API path. */
const SLUG = /^[\w.-]*\w[\w.-]*$/;

/**
 * The API path of a list, given as its address on trakt.tv, as `user/list`, or
 * as the number of the list. Null when it is none of these.
 */
export function traktListPath(input: string): string | null {
	const path = input
		.trim()
		.replace(/^(https?:\/\/)?([a-z]+\.)?trakt\.tv\//i, '')
		.replace(/[?#].*$/, '');
	const parts = path.split('/').filter(Boolean);
	if (parts.length === 0 || parts.some((part) => !SLUG.test(part))) return null;

	if (parts[0] === 'users' && parts.length >= 3) {
		if (parts[2] === 'watchlist') return `/users/${parts[1]}/watchlist`;
		if (parts[2] === 'lists' && parts[3]) return `/users/${parts[1]}/lists/${parts[3]}/items`;
		return null;
	}
	if (parts[0] === 'lists' && parts.length === 2) return `/lists/${parts[1]}/items`;
	if (parts.length === 1 && /^\d+$/.test(parts[0])) return `/lists/${parts[0]}/items`;
	if (parts.length === 2) {
		return parts[1] === 'watchlist'
			? `/users/${parts[0]}/watchlist`
			: `/users/${parts[0]}/lists/${parts[1]}/items`;
	}
	return null;
}

export class TraktListProvider implements ExternalListProvider {
	readonly type = 'trakt-list';
	readonly name = 'Trakt List';

	validateConfig(config: unknown): boolean {
		const listId = (config as Partial<TraktListConfig> | null)?.listId;
		return typeof listId === 'string' && traktListPath(listId) !== null;
	}

	async fetchItems(
		config: unknown,
		mediaType: SmartListMediaType | ''
	): Promise<ExternalListResult> {
		const failed = (error: string) => ({ items: [], totalCount: 0, failedCount: 0, error });
		const path = traktListPath((config as TraktListConfig).listId);
		if (!path) return failed('Not the address of a Trakt list');
		const app = await getTraktApp();
		if (!app) {
			return failed('Trakt is not set up: add its client ID in the metadata provider settings');
		}

		try {
			const items = (await new TraktClient(app).getItems(path))
				.map(({ type, title }) => ({
					tmdbId: title.ids.tmdb ?? undefined,
					imdbId: title.ids.imdb ?? undefined,
					mediaType: type === 'movie' ? ('movie' as const) : ('tv' as const),
					title: title.title,
					year: title.year ?? undefined,
					overview: title.overview ?? undefined,
					voteAverage: title.rating,
					voteCount: title.votes,
					originalLanguage: title.language ?? undefined
				}))
				.filter((item) => !mediaType || item.mediaType === mediaType);
			return { items, totalCount: items.length, failedCount: 0 };
		} catch (error) {
			if (error instanceof TraktError && [401, 403, 404].includes(error.status)) {
				return failed('Trakt has no public list at this address');
			}
			return failed(error instanceof Error ? error.message : String(error));
		}
	}
}
