/**
 * Translates the naming formats of Radarr and Sonarr.
 *
 * There, a token carries what surrounds it inside its own braces, as in
 * `{[Quality Full]}`; here those marks go around it: `{[{QualityFull}]}`. A token
 * without an equivalent is left out of the format and named, and a format that
 * means nothing without it is not translated at all.
 */

import { NamingService, type MediaNamingInfo } from '#lib/server/library/naming/NamingService.js';
import type { NamingConfig } from '#lib/server/library/naming/NamingService.js';
import { TemplateEngine } from '#lib/server/library/naming/template/index.js';
import { tokenRegistry } from '#lib/server/library/naming/tokens/index.js';
import type { ArrApp, ArrNamingKey, ArrNamingPlan } from '#lib/shared/arr-import.js';
import type { ArrNaming } from './ArrClient.js';

interface Equivalent {
	/** The same value, in tokens of this app. */
	format: string;
	/** The value is not quite the same: the title without its article moved, for example. */
	differs?: boolean;
}

const same = (format: string): Equivalent => ({ format });
const close = (format: string): Equivalent => ({ format, differs: true });

/** By the name of the token, without its case and separators. */
const TOKENS: Record<string, Equivalent> = {
	movietitle: same('{Title}'),
	moviecleantitle: same('{CleanTitle}'),
	movietitlethe: close('{Title}'),
	moviecleantitlethe: close('{CleanTitle}'),
	// Theirs skips the article: The Matrix is under M there and under T here.
	movietitlefirstcharacter: close('{Title:First}'),
	movieoriginaltitle: same('{OriginalTitle}'),
	moviecleanoriginaltitle: same('{OriginalCleanTitle}'),
	moviecollection: same('{Collection}'),
	moviecollectionthe: close('{Collection}'),
	moviecleancollectionthe: close('{CleanCollectionTitle}'),
	releaseyear: same('{Year}'),
	editiontags: same('{Edition}'),

	seriestitle: same('{Title}'),
	seriescleantitle: same('{CleanTitle}'),
	seriestitleyear: same('{Title} ({Year})'),
	// Cleaning takes the brackets around the year away too.
	seriescleantitleyear: same('{CleanTitle} {Year}'),
	seriestitlewithoutyear: same('{Title}'),
	seriescleantitlewithoutyear: same('{CleanTitle}'),
	seriestitlethe: close('{Title}'),
	seriescleantitlethe: close('{CleanTitle}'),
	seriestitletheyear: close('{Title} ({Year})'),
	seriescleantitletheyear: close('{CleanTitle} {Year}'),
	seriestitlethewithoutyear: close('{Title}'),
	seriescleantitlethewithoutyear: close('{CleanTitle}'),
	seriestitlefirstcharacter: close('{Title:First}'),
	seriesyear: same('{Year}'),
	season: same('{Season}'),
	episode: same('{Episode}'),
	absolute: same('{Absolute}'),
	airdate: same('{AirDate}'),
	episodetitle: same('{EpisodeTitle}'),
	episodecleantitle: same('{EpisodeCleanTitle}'),

	imdbid: same('{ImdbId}'),
	tmdbid: same('{TmdbId}'),
	tvdbid: same('{TvdbId}'),
	releasegroup: same('{ReleaseGroup}'),
	qualityfull: same('{QualityFull}'),
	// `Quality Title` is known here too, but as the resolution alone.
	qualitytitle: same('{Quality}'),
	qualityproper: same('{Proper}{Repack}'),
	mediainfovideo: same('{VideoCodec}'),
	mediainfovideocodec: same('{VideoCodec}'),
	mediainfovideobitdepth: same('{BitDepth}'),
	mediainfovideodynamicrangetype: same('{HDR}'),
	mediainfoaudio: same('{AudioCodec}'),
	mediainfoaudiocodec: same('{AudioCodec}'),
	mediainfoaudiochannels: same('{AudioChannels}'),
	mediainfo3d: same('{3D}'),
	mediainfosimple: same('{VideoCodec} {AudioCodec}')
};

/** Their output has no letters and no spaces, so the way they are written changes nothing. */
const PLAIN = new Set([
	'season',
	'episode',
	'absolute',
	'releaseyear',
	'seriesyear',
	'tmdbid',
	'tvdbid',
	'mediainfovideobitdepth',
	'mediainfoaudiochannels'
]);
const NUMBERS = new Set(['season', 'episode', 'absolute']);

const TOKEN =
	/\{([- ._[(]*)([a-z0-9]+(?:[- ._]+[a-z0-9]+)?)(?::([ ,a-z0-9|+-]+(?<![- ])))?([- ._)\]]*)\}/iy;

interface TokenPart {
	kind: 'token';
	/** As the app writes it, for the report. */
	name: string;
	prefix: string;
	suffix: string;
	/** Null without an equivalent. */
	format: string | null;
}
type Part = { kind: 'text'; text: string } | TokenPart;

export interface ConvertedFormat {
	/** Null when nothing is left that tells one file or folder from another. */
	format: string | null;
	/** Tokens with no equivalent, which the format goes without. */
	dropped: string[];
	/** Tokens whose value is written another way here. */
	changed: string[];
}

export function convertFormat(
	app: ArrApp,
	source: string,
	/** One of these has to be in the result. */
	needed: string[]
): ConvertedFormat {
	const dropped = new Set<string>();
	const changed = new Set<string>();
	const parts = readTags(app, readParts(source, dropped, changed), changed);
	const format = writeParts(parts, changed)
		.replace(/ {2,}/g, ' ')
		.split(/[\\/]/)
		.map((folder) => folder.trim())
		.filter(Boolean)
		.join('/');

	const parsed = new TemplateEngine(tokenRegistry).parse(format);
	const tellsApart = needed.some((token) =>
		new RegExp(`\\{${token}(:(?!First)[^{}]+)?\\}`).test(format)
	);
	return {
		format: parsed.valid && tellsApart ? format : null,
		dropped: [...dropped],
		changed: [...changed]
	};
}

function readParts(source: string, dropped: Set<string>, changed: Set<string>): Part[] {
	const parts: Part[] = [];
	let text = '';
	const endText = () => {
		if (text) parts.push({ kind: 'text', text });
		text = '';
	};
	for (let at = 0; at < source.length;) {
		TOKEN.lastIndex = at;
		const match = TOKEN.exec(source);
		if (!match) {
			// `{{` is how Sonarr writes a brace.
			text += source[at];
			at += source.startsWith('{{', at) || source.startsWith('}}', at) ? 2 : 1;
			continue;
		}
		at += match[0].length;
		endText();
		parts.push(readToken(match[1], match[2], match[3], match[4], dropped, changed));
	}
	endText();
	return parts;
}

function readToken(
	prefix: string,
	name: string,
	spec: string | undefined,
	suffix: string,
	dropped: Set<string>,
	changed: Set<string>
): TokenPart {
	const key = name.toLowerCase().replace(/[^a-z0-9]/g, '');
	const equivalent = TOKENS[key];
	const shown = spec ? `${name}:${spec}` : name;
	if (!equivalent) {
		dropped.add(shown);
		return { kind: 'token', name: shown, prefix, suffix, format: null };
	}

	let { format } = equivalent;
	let differs = equivalent.differs ?? false;
	if (spec && NUMBERS.has(key) && /^0+$/.test(spec)) {
		format = format.replace('}', `:${spec}}`);
	} else if (spec && /^movie(clean)?title$/.test(key) && /^[a-z]{2}$/i.test(spec)) {
		format = format.replace('}', `:${spec.toUpperCase()}}`);
	} else if (spec) {
		// A longest length, mostly.
		differs = true;
	}

	// `{movie.title}` asks for dots and small letters; here a format cannot.
	const separator = name.match(/[^a-z0-9]+/i)?.[0].trim();
	if (key === 'airdate') {
		differs ||= separator !== '-';
	} else if (!PLAIN.has(key)) {
		const letters = name.replace(/[^a-z]/gi, '');
		const isOneCase = letters === letters.toLowerCase() || letters === letters.toUpperCase();
		const isId = key === 'imdbid' && letters !== letters.toUpperCase();
		differs ||= Boolean(separator) || (isOneCase && !isId);
	}
	if (differs) changed.add(shown);
	return { kind: 'token', name: shown, prefix, suffix, format };
}

/**
 * `{tmdb-{TmdbId}}` and `{edition-{Edition Tags}}` are for Plex. Here braces around
 * a token only make it optional and are not part of the name; the one token that
 * writes them is the one of the whole id.
 */
function readTags(app: ArrApp, parts: Part[], changed: Set<string>): Part[] {
	return parts.flatMap((part, index): Part[] => {
		const before = parts[index - 1];
		const after = parts[index + 1];
		if (part.kind !== 'token' || before?.kind !== 'text' || after?.kind !== 'text') return [part];
		const tag = before.text.match(/[[{]([a-z]+-)$/i);
		if (!tag || !/^[\]}]/.test(after.text)) return [part];
		const isBraced = tag[0].startsWith('{');
		if (part.format && !isBraced) return [part];

		before.text = before.text.slice(0, -tag[0].length);
		after.text = after.text.slice(1);
		// The tag means nothing without its token.
		if (!part.format) return [];
		const id = part.format.match(/^\{(Imdb|Tmdb|Tvdb)Id\}$/)?.[1];
		if (!id) {
			changed.add(part.name);
			return [{ ...part, prefix: tag[1] + part.prefix }];
		}
		if (id !== (app === 'sonarr' ? 'Tvdb' : 'Tmdb')) changed.add(part.name);
		return [{ ...part, format: app === 'sonarr' ? '{SeriesId}' : '{MediaId}' }];
	});
}

const openBrackets = (text: string) =>
	(text.match(/[[(]/g)?.length ?? 0) - (text.match(/[\])]/g)?.length ?? 0);

function writeParts(parts: Part[], changed: Set<string>): string {
	let output = '';
	for (let index = 0; index < parts.length; index += 1) {
		const part = parts[index];
		if (part.kind === 'text') {
			// Left around a token they would vanish with their text.
			if (/[{}]/.test(part.text)) changed.add('{ }');
			output += part.text.replace(/[{}]/g, '');
			continue;
		}
		// `{[Audio}{ Channels]}`: brackets that open in one token and close in another.
		const group = [part];
		let open = openBrackets(part.prefix + part.suffix);
		for (let next = index + 1; open > 0 && next < parts.length; next += 1) {
			const other = parts[next];
			if (other.kind === 'text') break;
			group.push(other);
			open += openBrackets(other.prefix + other.suffix);
		}
		const members = open === 0 ? group : [part];
		index += members.length - 1;
		output += writeGroup(members);
	}
	return output;
}

function writeGroup(members: TokenPart[]): string {
	if (members.every(({ format }) => format === null)) return '';
	const content = members
		.map(({ prefix, format, suffix }) =>
			format === null ? (prefix + suffix).replace(/[^[\]()]/g, '') : prefix + format + suffix
		)
		.join('');
	const isBare = members.every(({ prefix, suffix }) => !prefix.trim() && !suffix.trim());
	const inner = content.trim();
	// Spaces at the edge of an optional block are cut off: they go outside.
	const [start, end] = [/^ /.test(content) ? ' ' : '', / $/.test(content) ? ' ' : ''];
	return start + (isBare ? inner : `{${inner}}`) + end;
}

// -----------------------------------------------------------------------------
// The settings of each app
// -----------------------------------------------------------------------------

const TITLES = [
	'Title',
	'CleanTitle',
	'OriginalTitle',
	'OriginalCleanTitle',
	'MediaId',
	'SeriesId'
];
const IDS = ['TmdbId', 'ImdbId', 'TvdbId'];
const EPISODES = ['Episode', 'Absolute', 'AirDate'];

type FormatKey = Exclude<ArrNamingKey, 'colonReplacement' | 'multiEpisodeStyle' | 'specialsFolder'>;
type FormatField = {
	[K in keyof ArrNaming]-?: NonNullable<ArrNaming[K]> extends string ? K : never;
}[keyof ArrNaming];

const FORMATS: Record<ArrApp, [FormatKey, FormatField, string[]][]> = {
	radarr: [
		['movieFolderFormat', 'movieFolderFormat', [...TITLES, ...IDS]],
		['movieFileFormat', 'standardMovieFormat', [...TITLES, ...IDS]]
	],
	sonarr: [
		['seriesFolderFormat', 'seriesFolderFormat', [...TITLES, ...IDS]],
		['seasonFolderFormat', 'seasonFolderFormat', ['Season']],
		['episodeFileFormat', 'standardEpisodeFormat', EPISODES],
		['dailyEpisodeFormat', 'dailyEpisodeFormat', EPISODES],
		['animeEpisodeFormat', 'animeEpisodeFormat', EPISODES]
	]
};

const COLONS: NamingConfig['colonReplacement'][] = [
	'delete',
	'dash',
	'spaceDash',
	'spaceDashSpace',
	'smart'
];

/**
 * By what the file is called, not by the name of the style: "extend" is
 * S01E01-02-03 in Sonarr and S01E01E02E03 here.
 */
const MULTI_EPISODE: { name: string; style: NamingConfig['multiEpisodeStyle']; same: boolean }[] = [
	{ name: 'S01E01-02-03', style: 'duplicate', same: false },
	{ name: 'S01E01.S01E02.S01E03', style: 'repeat', same: false },
	{ name: 'S01E01E02E03', style: 'extend', same: true },
	{ name: 'S01E01-E02-E03', style: 'duplicate', same: true },
	{ name: 'S01E01-03', style: 'range', same: false },
	{ name: 'S01E01-E03', style: 'range', same: true }
];

const SAMPLE: MediaNamingInfo = {
	title: 'The Example: Part One',
	originalTitle: 'The Example: Part One',
	collectionName: 'Example Collection',
	year: 2012,
	tmdbId: 1234,
	tvdbId: 5678,
	imdbId: 'tt0123456',
	resolution: '1080p',
	source: 'bluray',
	codec: 'x265',
	hdr: 'HDR10',
	bitDepth: '10',
	audioCodec: 'DTS',
	audioChannels: '5.1',
	releaseGroup: 'GROUP'
};
const SAMPLE_EPISODE: MediaNamingInfo = {
	...SAMPLE,
	seasonNumber: 1,
	episodeNumbers: [1],
	absoluteNumber: 1,
	episodeTitle: 'Pilot',
	airDate: '2012-07-15'
};

/** What a name looks like with these settings, and nothing else changed. */
function exampleOf(key: ArrNamingKey, config: NamingConfig): string {
	const service = new NamingService(config);
	switch (key) {
		case 'movieFolderFormat':
			return service.generateMovieFolderName(SAMPLE);
		case 'movieFileFormat':
		case 'colonReplacement':
			return service.generateMovieFileName(SAMPLE);
		case 'seriesFolderFormat':
			return service.generateSeriesFolderName(SAMPLE);
		case 'seasonFolderFormat':
			return service.generateSeasonFolderName(1, SAMPLE);
		case 'specialsFolder':
			return service.generateSeasonFolderName(0, SAMPLE);
		case 'multiEpisodeStyle':
			return service.generateEpisodeFileName({ ...SAMPLE_EPISODE, episodeNumbers: [1, 2, 3] });
		default:
			return service.generateEpisodeFileName({
				...SAMPLE_EPISODE,
				isDaily: key === 'dailyEpisodeFormat',
				isAnime: key === 'animeEpisodeFormat'
			});
	}
}

export interface ConvertedNaming {
	plan: ArrNamingPlan;
	/** What to set here; nothing when it has no equivalent. */
	changes: Partial<NamingConfig> | null;
}

export function convertNaming(
	app: ArrApp,
	naming: ArrNaming,
	current: NamingConfig
): ConvertedNaming[] {
	const converted: Omit<ConvertedNaming, 'plan'>[] = [];
	const plans: Omit<ArrNamingPlan, 'example' | 'status'>[] = [];
	const add = (
		plan: Partial<ArrNamingPlan> & Pick<ArrNamingPlan, 'key' | 'source'>,
		changes: Partial<NamingConfig> | null
	) => {
		plans.push({ target: null, dropped: [], changed: [], ...plan });
		converted.push({ changes });
	};

	for (const [key, field, needed] of FORMATS[app]) {
		const source = naming[field]?.trim();
		if (!source) continue;
		const { format, dropped, changed } = convertFormat(app, source, needed);
		add({ key, source, target: format, dropped, changed }, format ? { [key]: format } : null);
	}

	const colon = naming.replaceIllegalCharacters === false ? 0 : naming.colonReplacementFormat;
	if (colon !== undefined) {
		const style = typeof colon === 'number' ? COLONS[colon] : COLONS.find((name) => name === colon);
		add(
			{
				key: 'colonReplacement',
				source: style ?? (naming.customColonReplacementFormat || String(colon)),
				target: style
			},
			style ? { colonReplacement: style } : null
		);
	}

	if (app === 'sonarr') {
		const style = MULTI_EPISODE[naming.multiEpisodeStyle ?? -1];
		if (style) {
			add(
				{
					key: 'multiEpisodeStyle',
					source: style.name,
					target: style.style,
					changed: style.same ? [] : [style.name]
				},
				{ multiEpisodeStyle: style.style }
			);
		}
		const specials = naming.specialsFolderFormat?.trim();
		if (specials) {
			const isNamed = specials.toLowerCase() === 'specials';
			const isSeason = specials === naming.seasonFolderFormat?.trim();
			add(
				{ key: 'specialsFolder', source: specials, target: isNamed || isSeason ? specials : null },
				isNamed || isSeason ? { useSpecialsFolder: isNamed } : null
			);
		}
	}

	// The settings work together: the example shows a name with all of them.
	const all: NamingConfig = Object.assign(
		{ ...current },
		...converted.map(({ changes }) => changes)
	);
	return converted.map(({ changes }, index) => {
		const plan = plans[index];
		const isSet =
			changes !== null &&
			Object.entries(changes).every(([key, value]) => current[key as keyof NamingConfig] === value);
		return {
			changes,
			plan: {
				...plan,
				target: plan.target ?? null,
				dropped: plan.dropped ?? [],
				changed: plan.changed ?? [],
				status: changes === null ? 'unsupported' : isSet ? 'exists' : 'new',
				example: changes === null ? null : exampleOf(plan.key, all)
			}
		};
	});
}
