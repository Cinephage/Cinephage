/**
 * "Is this another act's version of the album?"
 *
 * Covers carry the title of the original. When their name gives the original
 * artist too, a check that looks for the artist anywhere in the name lets them
 * through.
 *
 * A release name is free text, and a wrong "yes" keeps the right release out.
 * So only one shape counts, where bare hyphens join the fields and the first
 * field is who plays:
 *
 *   Some Act-Album Artist-WEB-FLAC-2022-GROUP
 *
 * - The front has four or more characters, only Latin letters and spaces. An
 *   abbreviation, a catalogue number, a year, a site or another script may be no
 *   act.
 * - The front states no format, source or edition, and not "various", "unknown"
 *   or "soundtrack".
 * - The second field is exactly the title and the artist, more fields follow, and
 *   the artist is not named in them.
 * - No word of the front starts like a word of the artist or of a track credit,
 *   or the other way round.
 * - The album is no compilation, soundtrack or classical music, where sources
 *   credit different people.
 *
 * A label or a series in front cannot be told from an act. Such a release is
 * rejected too; it stays in the list with the reason, and a person can pick it.
 */
import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { albums, artists, tracks } from '#lib/server/db/schema.js';
import { identityKey } from './album-identity.js';
import { compareSpellings } from './name-spellings.js';
import { parseMusicRelease } from './parse-release.js';
import { coreTitle } from './track-matching.js';

export interface WantedMusic {
	albumId: string;
	artist: string;
	/** The album title; for a track its own title as well. */
	titles: string[];
}

const FRONT = /^\p{Script=Latin}[\p{Script=Latin}\s_]{2,}\p{Script=Latin}$/u;
/** No bracket or comma, which set a name apart, and no space at the hyphens. */
const TITLE_AND_ARTIST = /^(?!\s)[\p{Script=Latin}\p{N}\s_'&]+(?<!\s)$/u;
export const NO_ACT = /\b(various|unknown|soundtrack)\b/;

/** `compareSpellings` of a wanted name and release text, as identity keys. */
function keyPairs(wanted: string, release: string): Array<[string, string]> {
	return compareSpellings(wanted, release).map(([name, text]) => [
		identityKey(name),
		identityKey(text)
	]);
}

/**
 * What stands in the artist's place of a release name when it is another act,
 * as written there. Null for every name that leaves a doubt.
 */
export function anotherArtistInFront(releaseTitle: string, wanted: WantedMusic): string | null {
	// Decomposed accents are no Latin letters to the patterns below.
	const [front, second = '', ...rest] = releaseTitle.normalize('NFC').split('-');
	if (!FRONT.test(front) || !TITLE_AND_ARTIST.test(second) || rest.length === 0) return null;

	const artist = identityKey(wanted.artist);
	const asWritten = wanted.titles.some(
		(title) => identityKey(second) === `${identityKey(title)} ${artist}`
	);
	// The search also finds title and artist in their other spellings, each in its own.
	const artists = keyPairs(wanted.artist, second);
	const otherSpelling =
		!asWritten &&
		wanted.titles.some((title) =>
			keyPairs(title, second).some(([titleKey, secondKey]) =>
				artists.some(([artistKey]) => secondKey === `${titleKey} ${artistKey}`)
			)
		);
	if (!asWritten && !otherSpelling) return null;

	// A release known as written is judged as written, so that no other spelling
	// lets a cover through. One known only by another spelling was not claimed
	// before: there a doubt in any spelling counts.
	const tail = rest.join(' ');
	const namedAgain = otherSpelling
		? keyPairs(wanted.artist, tail).some(([name, text]) => text.includes(name))
		: identityKey(tail).includes(artist);
	if (namedAgain) return null;

	if (NO_ACT.test(identityKey(front)) || NO_ACT.test(artist)) return null;
	const { format, source } = parseMusicRelease(front);
	if (format !== 'unknown' || source !== null || !coreTitle(front)) return null;

	const names = creditedNames(wanted);
	return names && !names.some((name) => shareAWord(front, name, otherSpelling)) ? front : null;
}

/** The artist and the names on the record; null when sources differ on them. */
export function creditedNames({ albumId, artist }: Omit<WantedMusic, 'titles'>): string[] | null {
	const rows = db
		.selectDistinct({
			artistGenres: artists.genres,
			genres: albums.genres,
			secondaryTypes: albums.secondaryTypes,
			credit: tracks.artistCredit
		})
		.from(albums)
		.innerJoin(artists, eq(albums.artistId, artists.id))
		.leftJoin(tracks, eq(tracks.albumId, albums.id))
		.where(eq(albums.id, albumId))
		.all();
	const unclear = rows.some(
		({ artistGenres, genres, secondaryTypes }) =>
			secondaryTypes?.includes('Soundtrack') ||
			[...(genres ?? []), ...(artistGenres ?? [])].some((genre) => /classical/i.test(genre))
	);
	return unclear ? null : [artist, ...rows.map(({ credit }) => credit ?? '')];
}

/**
 * "Lantern Trio" and "PaperLanternsOfficial" can both be "Paper Lanterns".
 * With `anySpelling`, also in the other spellings of the two names.
 */
function shareAWord(front: string, name: string, anySpelling: boolean): boolean {
	const pairs = anySpelling ? keyPairs(name, front) : [[identityKey(name), identityKey(front)]];
	return pairs.some((keys) => {
		const [first, second] = keys.map((key) =>
			key.split(' ').filter((word) => word && word !== 'the' && word !== 'and')
		);
		return first.some((x) => second.some((y) => x.startsWith(y) || y.startsWith(x)));
	});
}
