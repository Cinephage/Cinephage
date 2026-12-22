/**
 * The music catalog source: Deezer charts, one page at a time.
 *
 * Deezer guides ~50 requests per 5 s; the client in `deezerApi.ts` caches a
 * chart for an hour, so Discover holds at most a page of chart rows - the
 * standing rule for a source whose ToS cannot be verified: TTL-cached
 * enrichment, never a mirrored catalog.
 */

import {
	createDeezerApi,
	pickImage,
	type DeezerAlbum,
	type DeezerApi,
	type DeezerApiOptions
} from './deezerApi.js';
import type { CatalogItem, CatalogPage, CatalogSource } from './types.js';
import { mergeById } from './rows.js';

export const ROWS_PER_PAGE = 24;
const CHART_FETCH_ROWS = 100;

export interface DeezerChartOptions extends DeezerApiOptions {
	api?: DeezerApi;
}

/** The row shape the Discover surfaces return for music today. */
export function musicLegacyRows(items: CatalogItem[]): Record<string, unknown>[] {
	return items.map((item) => {
		// A Deezer chart row's id is its own numeric id; a MusicBrainz depth row's
		// id is its MBID, which `Number()` cannot parse - never invent a deezerId
		// from it.
		const numericId = Number(item.id);
		return {
			...(item.meta ?? {}),
			id: item.id,
			title: item.title,
			subtitle: item.subtitle ?? null,
			image_url: item.imageUrl ?? null,
			media_type: 'music',
			mbid: (item.meta?.mbid as string | undefined) ?? null,
			musicKind: (item.meta?.musicKind as string | undefined) ?? 'album',
			album_title: item.title,
			deezerId:
				(item.meta?.deezerId as number | undefined) ??
				(Number.isFinite(numericId) ? numericId : null),
			year: item.year ?? null,
			popularity: (item.meta?.popularity as number | undefined) ?? null,
			barcode: (item.meta?.barcode as string | undefined) ?? null
		};
	});
}

/** One chart album as a catalog item - shared by the grid and the landing shelves. */
export function chartAlbumItem(album: DeezerAlbum): CatalogItem {
	return {
		kind: 'music',
		id: String(album.id),
		title: album.title,
		subtitle: album.artist?.name,
		year: album.release_date ? Number(album.release_date.slice(0, 4)) || null : null,
		imageUrl: pickImage(album.cover_big, album.cover_medium),
		meta: {
			deezerId: album.id,
			deezerAlbumId: album.id,
			artistName: album.artist?.name ?? null,
			musicKind: 'album',
			popularity: album.fans ?? null,
			recordType: album.record_type ?? null,
			barcode: album.upc ?? null
		}
	};
}

/** `with_genres=132,116` (the shared facet parameter) or the legacy bare `genre`. */
export function parseGenreIds(raw: string | number | null | undefined): number[] {
	if (raw === null || raw === undefined || raw === '') return [];
	return String(raw)
		.split(/[|,]/)
		.map(Number)
		.filter((id) => Number.isFinite(id) && id > 0);
}

/** `with_record_type=album,single` - string ids, no numeric coercion. */
export function parseRecordTypes(raw: string | null | undefined): string[] {
	if (raw === null || raw === undefined || raw === '') return [];
	return String(raw)
		.split(/[|,]/)
		.map((value) => value.trim())
		.filter(Boolean);
}

export function createDeezerChartSource(options: DeezerChartOptions = {}): CatalogSource {
	const api = options.api ?? createDeezerApi(options);

	return {
		id: 'deezer',
		kinds: ['music'],
		facets: [],
		async discover(raw): Promise<CatalogPage | null> {
			const params = raw as {
				page?: number;
				genre?: number | string;
				withGenres?: string | number | null;
				withRecordType?: string | null;
			};
			const page = Math.max(1, Number(params.page ?? 1));
			const genreIds = parseGenreIds(params.withGenres ?? params.genre);
			const recordTypes = parseRecordTypes(params.withRecordType);
			const charts = await Promise.all(
				genreIds.length > 0
					? genreIds.map((genreId) => api.chartAlbums(genreId, CHART_FETCH_ROWS))
					: [api.chartAlbums(undefined, CHART_FETCH_ROWS)]
			);
			let rows = mergeById(charts.map((chart) => chart.rows));
			if (recordTypes.length > 0) {
				rows = rows.filter((album) => album.record_type && recordTypes.includes(album.record_type));
			}
			if (rows.length === 0) return null;
			const start = (page - 1) * ROWS_PER_PAGE;
			const items = rows.slice(start, start + ROWS_PER_PAGE).map(chartAlbumItem);
			return {
				items,
				pagination: {
					page,
					// Every row actually on hand, after the record-type filter - not
					// Deezer's unfiltered chart total, which would promise pages that
					// never have anything on them.
					total_pages: Math.max(1, Math.ceil(rows.length / ROWS_PER_PAGE)),
					total_results: rows.length
				}
			};
		}
	};
}

export const deezerChartSource = createDeezerChartSource();
