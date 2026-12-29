/**
 * A release with a neutral name can be another act's album of the same title:
 * its files fit the tracklist by their numbers. With the setting on, the tags
 * and titles of a finished download are asked before anything is imported.
 *
 * A "yes" blocklists the release, so it takes proof twice and every doubt is a
 * "no":
 *
 * - Every file is tagged with an artist, the same one. That name is clearly not
 *   the album's artist, and can be the name of an act.
 * - At least three files have a title that says something, and not one of the
 *   titles is a track of the album, however loosely compared. A song of the
 *   album is imported whoever the tags credit: a member, a project, a
 *   performer.
 */
import { eq } from 'drizzle-orm';
import { parseFile } from 'music-metadata';
import { db } from '#lib/server/db/index.js';
import { settings, tracks } from '#lib/server/db/schema.js';
import { creditedNames, NO_ACT } from './another-artist.js';
import { normalizeMusicName, type TaggedAudioFile } from './audio-folder.js';
import { parseFileName } from './track-matching.js';
import { calculateTitleSimilarity } from '#lib/server/library/title-matching.js';

const SETTING_KEY = 'music_import_refuse_other_artist';

/** Off unless the stored value is exactly "true". */
export function refusesOtherArtistImports(): boolean {
	const row = db
		.select({ value: settings.value })
		.from(settings)
		.where(eq(settings.key, SETTING_KEY))
		.get();
	return row?.value === 'true';
}

export function setRefusesOtherArtistImports(refuse: boolean): void {
	const value = String(refuse);
	db.insert(settings)
		.values({ key: SETTING_KEY, value })
		.onConflictDoUpdate({ target: settings.key, set: { value } })
		.run();
}

/** "Several" and "artists" in the languages a library or a tag may use. */
const MANY =
	'diverse|divers|diversi|diversos|varios|varias|varies|variados|verschiedene|verschillende|vari|multi|blandade|rozni|kulonbozo';
const PERFORMERS =
	'artists|artistes|artiesten|artistas|artisti|artist|interpreten|interpretes|interpreti|kunstler|autores|artister|wykonawcy|eloadok';
/** Ways of saying "several artists" that are not in NO_ACT. */
const SEVERAL = new RegExp(
	`^(va|v a|aa vv|vv aa|ost|sampler|compilations|(${MANY})( (${PERFORMERS}))?|(${PERFORMERS}) (${MANY}))$`
);
/** One of these in a name marks a site, an uploader or a label. */
const NOT_AN_ACT = new Set(
	'www http https com net org rip rips ripped ripper torrent torrents download downloads upload uploaded uploader tracker forum blog free mp3 flac web records recordings'.split(
		' '
	)
);
/** A name made of nothing but these says what the music is, not who plays. */
const GENERIC = new Set(
	'acoustic album alternative ambient artist artists bass blues broadway cast christmas classic classical country dance disco drum dubstep easy electro electronic electronica folk funk gospel hardcore hip hits hop house indie instrumental jazz latin listening lofi lounge metal music new no oldies original pop punk rap reggae rnb rock score soul synthwave techno track trance world'.split(
		' '
	)
);
/** Words of a title that only numbers a file: "Track 01", "Audio Track 2". */
const PLACEHOLDER = new Set(
	'audio cd disc disk faixa movement nr no number part piste pista side spur titel title traccia track unbekannt unknown untitled дорожка трек'.split(
		' '
	)
);
const WEB = /www\.|:\/\/|\.(com|net|org|ru|info|biz|cc)\b/i;
/** Han is left out: its traditional and simplified forms cannot be matched. */
const SCRIPTS = [
	'Latin',
	'Cyrillic',
	'Greek',
	'Arabic',
	'Hebrew',
	'Hangul',
	'Thai',
	'Hiragana',
	'Katakana'
].map((script) => new RegExp(`^\\p{Script=${script}}+$`, 'u'));

/**
 * The artist the tags name instead of this one, as written there. Null for every
 * download that leaves a doubt.
 */
export async function otherArtistInTags(
	albumId: string,
	artist: { name: string; sortName: string | null; mbid: string | null },
	files: TaggedAudioFile[]
): Promise<string | null> {
	const tags = files.map((file) => (file.albumArtist?.trim() || file.artist?.trim()) ?? '');
	const [tagged] = tags;
	const key = fold(tagged ?? '');
	if (!key || tags.some((tag) => fold(tag) !== key)) return null;

	const library = fold(artist.name);
	if ([key, library].some((name) => NO_ACT.test(name) || SEVERAL.test(name))) return null;
	const script = scriptOf(artist.name);
	if (!script || scriptOf(tagged) !== script || isNoName(tagged, artist.name)) return null;
	// A name of nothing but "the" and "and" leaves no word to compare
	if (words(artist.name).length === 0) return null;

	const credited = creditedNames({ albumId, artist: artist.name });
	if (!credited || !allSongsAreOthers(albumId, script, files)) return null;

	const proof = await moreArtistTags(files);
	const mbid = artist.mbid?.toLowerCase();
	if (!proof || (mbid && proof.ids.some((id) => id.toLowerCase() === mbid))) return null;
	const own = [...credited, artist.sortName ?? ''];
	const named = [
		...files.flatMap((file) => [file.albumArtist ?? '', file.artist ?? '']),
		...proof.names
	];
	return named.some((name) => own.some((mine) => canBeOneName(name, mine))) ? null : tagged;
}

/**
 * What the tags say about the artist beyond the one name: the full lists, the
 * sort names and the MusicBrainz ids. Null when a file cannot be read.
 */
async function moreArtistTags(
	files: TaggedAudioFile[]
): Promise<{ names: string[]; ids: string[] } | null> {
	const names: string[] = [];
	const ids: string[] = [];
	try {
		for (const file of files) {
			const { common } = await parseFile(file.absolutePath, { skipCovers: true });
			names.push(...(common.artists ?? []), ...(common.albumArtists ?? []));
			names.push(common.artistSort ?? '', common.albumArtistSort ?? '');
			ids.push(...(common.mbArtistId ?? []), ...(common.mbAlbumArtistId ?? []));
		}
	} catch {
		return null;
	}
	return { names, ids };
}

/** Case, accents and punctuation aside, in any script. */
function fold(text: string): string {
	return normalizeMusicName(text.replace(/['’‘`´]/g, '').replace(/&/g, ' and '));
}

/** Letters that tags often write without their mark, or as two. */
const PLAIN: Record<string, string> = {
	æ: 'a',
	ø: 'o',
	œ: 'o',
	ß: 'ss',
	ł: 'l',
	đ: 'd'
};

/** As fold, and "Laermer", "Lärmer" and "Larmer" are one. */
function plain(text: string): string {
	return fold(text)
		.replace(/[æøœßłđ]/g, (letter) => PLAIN[letter])
		.replace(/([aou])e/g, '$1');
}

/** The words of a name to compare. */
function words(name: string): string[] {
	return plain(name)
		.split(' ')
		.filter((word) => word && word !== 'the' && word !== 'and');
}

/**
 * A whole word in common, one name run together inside the other, or two
 * spellings of one name: "Qu$rlex" and "Quorlex".
 */
function canBeOneName(a: string, b: string): boolean {
	const [first, second] = [words(a), words(b)];
	if (first.some((word) => second.includes(word))) return true;
	const [short, long] = [first.join(''), second.join('')].sort((x, y) => x.length - y.length);
	if (!short) return false;
	if (short === long) return true;
	if (short.length < 5) return false;
	// At most two letters changed
	return long.includes(short) || calculateTitleSimilarity(short, long) >= 1 - 2.5 / long.length;
}

/** The one script of all its letters; null for none, a mix, or one not listed. */
function scriptOf(text: string): RegExp | null {
	const letters = text.replace(/\P{L}/gu, '');
	return SCRIPTS.find((script) => script.test(letters)) ?? null;
}

/** A site, an uploader, a genre, an abbreviation or a broken encoding. */
function isNoName(tagged: string, artist: string): boolean {
	// Characters an encoding read as another one leaves behind
	if (/[?\uFFFD\u0080-\u00BF\u00D7\u00F7]|\p{Cc}/u.test(tagged)) return true;
	const letters = tagged.normalize('NFC').match(/\p{L}/gu) ?? [];
	const accented = letters.filter((letter) => /[\u00C0-\u00FF]/.test(letter));
	if (accented.length * 2 >= letters.length) return true;
	// A domain
	if (/[\p{L}\p{N}]\.\p{L}{2,}|:\/\//u.test(tagged)) return true;

	const all = fold(tagged).split(' ');
	if (all.some((word) => NOT_AN_ACT.has(word))) return true;
	if (all.every((word) => GENERIC.has(word) || /^\p{N}+$/u.test(word))) return true;
	// Spelled out, or the initials of the artist
	if (all.every((word) => word.length === 1)) return true;
	const initials = (list: string[]) => list.map((word) => word[0]).join('');
	if ([initials(words(artist)), initials(fold(artist).split(' '))].includes(all.join(''))) {
		return true;
	}
	// One short word, or one with digits, as user names have
	return all.length === 1 && (all[0].length <= 4 || /\p{N}/u.test(all[0]));
}

/** Whether a title says which song it is: not empty, a number or an address. */
function saysSomething(title: string): boolean {
	if (WEB.test(title)) return false;
	return fold(title)
		.split(' ')
		.map((word) => word.replace(/\p{N}+/gu, ''))
		.some((word) => word.length > 1 && !PLACEHOLDER.has(word));
}

/** How many different songs the titles name; numbers alone do not set them apart. */
function songsNamed(titles: Array<string | null>): number {
	const named = titles.filter((title): title is string => !!title && saysSomething(title));
	return new Set(named.map((title) => fold(title).replace(/\P{L}/gu, ''))).size;
}

/** A title without what editions and guests add to it. */
function songKey(title: string): string {
	const bare = title
		.replace(/\([^()]*\)|\[[^[\]]*\]/g, ' ')
		.replace(/\s(feat|ft|featuring)\b.*$/i, '');
	// A title may be nothing but brackets
	return (plain(bare) || plain(title)).replace(/\bpt\b/g, 'part');
}

/**
 * The same words, one title inside the other as whole words, or three words and
 * more that are all in the other, in any order: "Study No. 4" with the key
 * before or after the number.
 */
function sameSong(a: string, b: string): boolean {
	const [short, long] = [songKey(a), songKey(b)].sort((x, y) => x.length - y.length);
	if (!short) return false;
	const letters = short.replaceAll(' ', '');
	if (letters === long.replaceAll(' ', '')) return true;
	if (letters.length >= 4 && ` ${long} `.includes(` ${short} `)) return true;
	const needed = short.split(' ');
	const there = new Set(long.split(' '));
	return needed.length >= 3 && needed.every((word) => there.has(word));
}

/**
 * Whether the files name songs, and none of them is on the album. False where
 * that cannot be told: too few titles on either side, or another script.
 */
function allSongsAreOthers(albumId: string, script: RegExp, files: TaggedAudioFile[]): boolean {
	const listed = db
		.select({ title: tracks.title })
		.from(tracks)
		.where(eq(tracks.albumId, albumId))
		.all()
		.map((track) => track.title);
	const tagged = files.map((file) => file.title);
	// A file name can show that a song is the album's, not that it is another
	const found = [...tagged, ...files.map((file) => parseFileName(file.fileName).title)].filter(
		(title): title is string => !!title
	);
	const foreign = (title: string) => /\p{L}/u.test(title) && scriptOf(title) !== script;
	if ([...listed, ...found].some(foreign)) return false;
	if (songsNamed(listed) < 3 || songsNamed(tagged) < 3) return false;

	return !found.some((title) => listed.some((track) => sameSong(title, track)));
}
