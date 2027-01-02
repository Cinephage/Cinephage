/**
 * Search for Prowlarr clients, through the same search the app itself runs:
 * priority, rate limits, back-off and daily limits all apply.
 *
 * Every search goes out as free text. Film and show searches of the app drop
 * whatever does not match the title, where Prowlarr returns what the indexers
 * answer and leaves the choice to the client.
 */

import { z } from 'zod';
import { getIndexerManager } from '#lib/server/indexers/IndexerManager.js';
import type { ReleaseResult, SearchResult } from '#lib/server/indexers/types/index.js';
import { redactUrl } from '#lib/server/utils/urlSecurity.js';
import {
	isWanted,
	listExternalIndexers,
	toCategoryResource,
	type ExternalIndexer
} from './indexers.js';
import { createDownloadLink } from './links.js';

const ALL_USENET = -1;
const ALL_TORRENT = -2;

const count = z.coerce.number().int().min(0).max(10_000).optional();
/** Repeated parameters, comma-separated ones, or both. */
const ids = z
	.array(z.string())
	.transform((values) => values.flatMap((value) => value.split(',')).filter((id) => id.trim()))
	.pipe(z.array(z.coerce.number<string>().int()));

export const searchSchema = z.object({
	query: z.string().trim().max(500).default(''),
	indexerIds: ids,
	categories: ids,
	limit: count,
	offset: count
});
export type ProwlarrSearch = z.infer<typeof searchSchema>;

/** Whether the indexer has a category that was asked for. */
const covers = ({ categories }: ExternalIndexer, wanted: number[]) =>
	wanted.length === 0 ||
	[...categories.keys()].some(
		(id) => isWanted(id, wanted) || wanted.some((w) => isWanted(w, [id]))
	);

export interface FoundRelease {
	release: ReleaseResult;
	indexer: ExternalIndexer;
}

/** The outcome for the indexers asked; `result` is null when none could be. */
export async function searchIndexers(
	indexers: ExternalIndexer[],
	{ query, categories: wanted, limit, offset = 0 }: Omit<ProwlarrSearch, 'indexerIds'>
): Promise<{ found: FoundRelease[]; result: SearchResult | null }> {
	const asked = indexers.filter((indexer) => indexer.enabled && covers(indexer, wanted));
	if (!query || asked.length === 0) return { found: [], result: null };

	// An indexer maps the categories one by one: a parent alone would miss its children.
	const known = new Set(asked.flatMap(({ categories }) => [...categories.keys()]));
	const categories = [
		...new Set([...wanted, ...[...known].filter((id) => wanted.length && isWanted(id, wanted))])
	];
	const manager = await getIndexerManager();
	const result = await manager.search(
		{
			searchType: 'basic',
			query,
			indexerIds: asked.map(({ config }) => config.id),
			categories: categories.length > 0 ? categories : undefined
		},
		{ searchSource: 'automatic' }
	);

	const byId = new Map(asked.map((indexer) => [indexer.config.id, indexer]));
	const found = result.releases.flatMap((release) => {
		const indexer = byId.get(release.indexerId);
		// Not every indexer can limit a search to a category.
		const matches =
			wanted.length === 0 ||
			release.categories.length === 0 ||
			release.categories.some((id) => isWanted(id, wanted));
		return indexer && matches ? [{ release, indexer }] : [];
	});
	return { found: found.slice(offset, limit ? offset + limit : undefined), result };
}

export async function searchAll(search: ProwlarrSearch): Promise<FoundRelease[]> {
	const { indexerIds } = search;
	const indexers = (await listExternalIndexers()).filter(
		({ arrId, config }) =>
			indexerIds.length === 0 ||
			indexerIds.includes(arrId) ||
			indexerIds.includes(config.protocol === 'usenet' ? ALL_USENET : ALL_TORRENT)
	);
	return (await searchIndexers(indexers, search)).found;
}

/** What the JSON and the XML answers both tell about a release. */
export function describeRelease(
	{ release, indexer }: FoundRelease,
	origin: string,
	apiKey: string | null
) {
	const linkTo = (url: string | undefined) =>
		url
			? createDownloadLink(origin, apiKey, indexer, release.title, {
					url,
					details: release.commentsUrl
				})
			: null;
	const isMagnet = release.downloadUrl?.startsWith('magnet:');
	const { torrent, usenet } = release;
	// The search result counts a Usenet release as having 0 seeders, which reads as a dead torrent.
	const isTorrent = indexer.config.protocol === 'torrent';
	return {
		guid: redactUrl(release.guid),
		title: release.title,
		size: release.size,
		publishDate: release.publishDate,
		infoUrl: release.commentsUrl ? redactUrl(release.commentsUrl) : null,
		downloadUrl: isMagnet ? null : linkTo(release.downloadUrl),
		magnetUrl: linkTo(
			torrent?.magnetUrl ?? release.magnetUrl ?? (isMagnet ? release.downloadUrl : undefined)
		),
		infoHash: torrent?.infoHash ?? release.infoHash ?? null,
		seeders: isTorrent ? (torrent?.seeders ?? release.seeders ?? null) : null,
		leechers: isTorrent ? (torrent?.leechers ?? release.leechers ?? null) : null,
		grabs: torrent?.grabs ?? usenet?.grabs ?? release.grabs ?? null,
		files: usenet?.fileCount ?? null,
		isFreeleech: torrent?.freeleech === true || torrent?.downloadFactor === 0
	};
}

export function toReleaseResource(found: FoundRelease, origin: string, apiKey: string | null) {
	const { release, indexer } = found;
	const { isFreeleech, infoUrl, publishDate, ...common } = describeRelease(found, origin, apiKey);
	const ageMinutes = Math.max(0, (Date.now() - publishDate.getTime()) / 60_000);
	return {
		...common,
		age: Math.floor(ageMinutes / 1440),
		ageHours: ageMinutes / 60,
		ageMinutes,
		indexerId: indexer.arrId,
		indexer: indexer.config.name,
		sortTitle: release.title.toLowerCase(),
		imdbId: Number(release.imdbId?.replace(/\D/g, '') ?? 0),
		tmdbId: release.tmdbId ?? 0,
		tvdbId: release.tvdbId ?? 0,
		tvMazeId: 0,
		publishDate: publishDate.toISOString(),
		commentUrl: infoUrl,
		infoUrl,
		indexerFlags: isFreeleech ? ['freeleech'] : [],
		categories: release.categories.map(toCategoryResource),
		protocol: indexer.config.protocol,
		fileName: `${release.title}.${indexer.config.protocol === 'usenet' ? 'nzb' : 'torrent'}`
	};
}
