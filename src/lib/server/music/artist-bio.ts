/**
 * A short artist biography, sourced through MusicBrainz's own Wikipedia
 * relation rather than guessing an article by name - the same identity
 * MusicBrainz already vouches for, not a text search that could land on a
 * same-named artist's page.
 *
 * Wikipedia's summary API answers both the bio extract and a photo
 * (`originalimage`/`thumbnail`) from one request, so this is the only extra
 * fetch an artist page pays beyond the MusicBrainz lookup itself.
 */

import { musicBrainz } from './musicbrainz.js';
import { cachedByKey } from './pageCache.js';
import { createChildLogger } from '#lib/logging/index.js';

const logger = createChildLogger({ module: 'ArtistBio', logDomain: 'streams' });

const FETCH_TIMEOUT_MS = 8_000;
/** A whole Wikipedia lead section is paragraphs long - this stays an excerpt. */
const MAX_LENGTH = 480;

export interface ArtistBio {
	text: string;
	/** The Wikipedia article - required attribution for reusing its text. */
	sourceUrl: string;
	/** Wikipedia's own lead photo for the article, if it has one. */
	imageUrl: string | null;
}

interface WikipediaSummary {
	extract?: string;
	content_urls?: { desktop?: { page?: string } };
	originalimage?: { source?: string };
	thumbnail?: { source?: string };
}

/** Cuts at the last sentence or word boundary inside the limit, not mid-word. */
function truncate(text: string): string {
	if (text.length <= MAX_LENGTH) return text;
	const slice = text.slice(0, MAX_LENGTH);
	const lastSentence = slice.lastIndexOf('. ');
	if (lastSentence > MAX_LENGTH * 0.5) return slice.slice(0, lastSentence + 1);
	const lastSpace = slice.lastIndexOf(' ');
	return `${slice.slice(0, lastSpace > 0 ? lastSpace : MAX_LENGTH)}…`;
}

export async function fetchArtistBio(mbid: string): Promise<ArtistBio | null> {
	return cachedByKey(`artist-bio:${mbid}`, async () => {
		let wikipediaUrl: string | null;
		try {
			wikipediaUrl = await musicBrainz.getArtistWikipediaUrl(mbid);
		} catch (err) {
			logger.debug({ err, mbid }, '[ArtistBio] MusicBrainz relation lookup failed');
			return null;
		}
		if (!wikipediaUrl) return null;

		const title = decodeURIComponent(wikipediaUrl.split('/wiki/')[1] ?? '');
		if (!title) return null;

		try {
			const response = await fetch(
				`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title)}`,
				{ headers: { accept: 'application/json' }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }
			);
			if (!response.ok) return null;
			const body = (await response.json()) as WikipediaSummary;
			if (!body.extract) return null;
			return {
				text: truncate(body.extract),
				sourceUrl: body.content_urls?.desktop?.page ?? wikipediaUrl,
				imageUrl: body.originalimage?.source ?? body.thumbnail?.source ?? null
			};
		} catch (err) {
			logger.debug({ err, mbid, title }, '[ArtistBio] Wikipedia summary fetch failed');
			return null;
		}
	});
}
