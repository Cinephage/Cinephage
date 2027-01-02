/**
 * The Torznab/Newznab endpoint Prowlarr has for each indexer
 * (NewznabController), which is how most of its clients search.
 */

import { XMLBuilder } from 'fast-xml-parser';
import { z } from 'zod';
import { getIndexerManager } from '#lib/server/indexers/IndexerManager.js';
import { getPersistentStatusTracker } from '#lib/server/indexers/status/index.js';
import { redactText } from '#lib/server/utils/urlSecurity.js';
import { categoryTree, findExternalIndexer, type ExternalIndexer } from './indexers.js';
import { describeRelease, searchIndexers, searchSchema, type FoundRelease } from './search.js';

const FEED = 'application/rss+xml; charset=utf-8';
const SEARCHES = new Set(['search', 'tvsearch', 'movie', 'music', 'book']);
/** Seconds to come back after when the reason gives no better answer. */
const RETRY_AFTER = 60;

const builder = new XMLBuilder({
	ignoreAttributes: false,
	attributeNamePrefix: '@',
	suppressEmptyNode: true
});

/** Characters no XML document may hold, which odd titles do. */
// eslint-disable-next-line no-control-regex
const NOT_XML = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g;

const toXml = (root: object): string =>
	`<?xml version="1.0" encoding="UTF-8"?>\n${builder.build(root).replace(NOT_XML, '')}`;

export function errorXml(
	status: number,
	code: number,
	description: string,
	headers: Record<string, string> = {}
): Response {
	return new Response(toXml({ error: { '@code': code, '@description': description } }), {
		status,
		headers: { 'Content-Type': FEED, ...headers }
	});
}

/** Why an indexer cannot be used right now, as an answer, or null when it can. */
export async function refusalOf(
	indexer: ExternalIndexer,
	kind: 'requests' | 'grabs'
): Promise<Response | null> {
	if (!indexer.enabled) return errorXml(410, 410, 'Indexer is disabled');
	const { id } = indexer.config;
	const instance = await (await getIndexerManager()).getIndexerInstance(id);
	if (instance?.isDailyLimitReached?.(kind)) {
		return tooMany('The daily limit set for this indexer is reached', secondsToMidnight());
	}
	const tracker = getPersistentStatusTracker();
	if (kind === 'requests' && !tracker.canUse(id)) {
		const seconds = Math.ceil(tracker.getWaitTime(id) / 1000);
		return tooMany('Indexer is disabled for now due to recent failures', seconds);
	}
	return null;
}

export const tooMany = (description: string, seconds = RETRY_AFTER): Response =>
	errorXml(429, 429, description, { 'Retry-After': String(Math.max(1, seconds)) });

/** The daily limits start over at midnight UTC. */
function secondsToMidnight(): number {
	const day = 24 * 60 * 60 * 1000;
	return Math.ceil((day - (Date.now() % day)) / 1000);
}

/** Season and episode in the form most releases are named in. */
function withEpisode(query: string, season: string | null, episode: string | null): string {
	if (!season) return query;
	// A daily show: the year as the season, and month/day as the episode.
	if (episode?.includes('/')) return `${query} ${season}.${episode.replace('/', '.')}`.trim();
	const two = (value: string) => value.replace(/\D/g, '').padStart(2, '0');
	return `${query} S${two(season)}${episode ? `E${two(episode)}` : ''}`.trim();
}

export async function handleNewznab(
	arrId: number,
	params: URLSearchParams,
	origin: string,
	apiKey: string | null
): Promise<Response> {
	const type = params.get('t')?.toLowerCase();
	if (!type) return errorXml(400, 200, 'Missing parameter (t)');
	const indexer = await findExternalIndexer(arrId);
	if (!indexer) return errorXml(404, 404, 'Indexer not found');
	if (type === 'caps') {
		return new Response(capsXml(indexer), { headers: { 'Content-Type': FEED } });
	}
	if (!SEARCHES.has(type)) return errorXml(400, 202, `No such function (${type})`);

	const parsed = searchSchema.safeParse({
		query: withEpisode(params.get('q') ?? '', params.get('season'), params.get('ep')),
		indexerIds: [],
		categories: params.getAll('cat'),
		limit: params.get('limit') || undefined,
		offset: params.get('offset') || undefined
	});
	if (!parsed.success) {
		return errorXml(400, 201, `Incorrect parameter (${z.prettifyError(parsed.error)})`);
	}
	// Ids are not among the announced parameters, and the newest releases are not
	// offered: answering with something else would mislead the client.
	if (!parsed.data.query) return errorXml(400, 200, 'Missing parameter (q)');

	const refusal = await refusalOf(indexer, 'requests');
	if (refusal) return refusal;

	const { found, result } = await searchIndexers([indexer], parsed.data);
	const failure =
		result?.indexerResults[0]?.error ??
		result?.rejectedIndexers?.find(({ indexerId }) => indexerId === indexer.config.id)?.message;
	if (failure && found.length === 0) {
		// The search itself may have used up the limit, or started a back-off.
		return (await refusalOf(indexer, 'requests')) ?? errorXml(500, 900, redactText(failure));
	}
	return new Response(releasesXml(indexer, found, origin, apiKey), {
		headers: { 'Content-Type': FEED }
	});
}

function capsXml({ config, capabilities, categories }: ExternalIndexer): string {
	const text = { '@available': 'yes', '@supportedParams': 'q' };
	return toXml({
		caps: {
			server: { '@title': config.name },
			limits: {
				'@default': capabilities?.limitDefault ?? 100,
				'@max': capabilities?.limitMax ?? 100
			},
			searching: {
				search: text,
				'tv-search': { '@available': 'yes', '@supportedParams': 'q,season,ep' },
				'movie-search': text,
				'music-search': text,
				'audio-search': text,
				'book-search': text
			},
			categories: {
				category: categoryTree(categories).map(({ id, name, subCategories }) => ({
					'@id': id,
					'@name': name,
					subcat: subCategories.map((child) => ({ '@id': child.id, '@name': child.name }))
				}))
			}
		}
	});
}

function releasesXml(
	{ arrId, config }: ExternalIndexer,
	found: FoundRelease[],
	origin: string,
	apiKey: string | null
): string {
	const isTorrent = config.protocol === 'torrent';
	const prefix = isTorrent ? 'torznab' : 'newznab';
	const item = found.map((entry) => {
		const { release } = entry;
		const details = describeRelease(entry, origin, apiKey);
		const link = details.downloadUrl ?? details.magnetUrl;
		const attributes: [string, string | number | null | undefined][] = [
			...release.categories.map((id): [string, number] => ['category', id]),
			['files', details.files],
			['grabs', details.grabs],
			['tvdbid', release.tvdbId],
			['tmdbid', release.tmdbId],
			['imdb', release.imdbId?.replace(/\D/g, '')]
		];
		if (isTorrent) {
			attributes.push(
				['seeders', details.seeders],
				[
					'peers',
					details.seeders === null || details.leechers === null
						? null
						: details.seeders + details.leechers
				],
				['infohash', details.infoHash],
				['magneturl', details.magnetUrl],
				['minimumratio', release.torrent?.minimumRatio],
				[
					'minimumseedtime',
					// Minutes here, seconds in Torznab.
					release.torrent?.minimumSeedTime && release.torrent.minimumSeedTime * 60
				],
				['downloadvolumefactor', details.isFreeleech ? 0 : (release.torrent?.downloadFactor ?? 1)],
				['uploadvolumefactor', release.torrent?.uploadFactor ?? 1],
				['tag', details.isFreeleech ? 'freeleech' : null]
			);
		}
		return {
			title: details.title,
			guid: details.guid,
			prowlarrindexer: { '@id': arrId, '#text': config.name },
			...(details.infoUrl && { comments: details.infoUrl }),
			pubDate: details.publishDate.toUTCString(),
			size: details.size,
			...(link && {
				link,
				enclosure: {
					'@url': link,
					'@length': details.size,
					'@type': isTorrent ? 'application/x-bittorrent' : 'application/x-nzb'
				}
			}),
			category: release.categories,
			[`${prefix}:attr`]: attributes.flatMap(([name, value]) =>
				value === null || value === undefined || value === ''
					? []
					: [{ '@name': name, '@value': value }]
			)
		};
	});
	return toXml({
		rss: {
			'@version': '2.0',
			[`@xmlns:${prefix}`]: isTorrent
				? 'http://torznab.com/schemas/2015/feed'
				: 'http://www.newznab.com/DTD/2010/feeds/attributes/',
			channel: { title: config.name, item }
		}
	});
}
