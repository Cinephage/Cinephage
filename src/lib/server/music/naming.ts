/**
 * Music naming: the movie/TV template engine with its own token set.
 *
 * A separate registry because names like `{Year}` or `{BitDepth}` mean
 * something else for video. Used by the importer and the rename action, so the
 * two can never disagree about what a file should be called.
 */

import { join } from 'node:path';
import type { MusicNamingInfo, NamingConfig } from '#lib/server/library/naming/NamingService.js';
import { TemplateEngine } from '#lib/server/library/naming/template/TemplateEngine.js';
import { TokenRegistry } from '#lib/server/library/naming/tokens/registry.js';
import type { TokenDefinition } from '#lib/server/library/naming/tokens/types.js';
import { sanitizeMusicSegment } from './paths.js';

type Value = string | number | null | undefined;

function token(
	name: string,
	description: string,
	value: (info: MusicNamingInfo) => Value
): TokenDefinition {
	return {
		name,
		description,
		category: 'core',
		applicability: [],
		render: (info) => String((info.music && value(info.music)) || '')
	};
}

/** A number token that honors zero padding, as in `{Track:00}`. */
function numberToken(
	name: string,
	description: string,
	value: (info: MusicNamingInfo) => number | null | undefined
): TokenDefinition {
	return {
		name,
		description,
		category: 'core',
		applicability: [],
		supportsFormatSpec: true,
		render: (info, _config, formatSpec) => {
			const number = info.music ? value(info.music) : null;
			return number ? String(number).padStart(formatSpec?.length ?? 1, '0') : '';
		}
	};
}

const MUSIC_TOKENS: TokenDefinition[] = [
	token('AlbumArtist', 'Artist the album belongs to; use this for folders', (i) => i.albumArtist),
	token(
		'Artist',
		'Artist credit of the track, including features',
		(i) => i.artist || i.albumArtist
	),
	token('Album', 'Album title', (i) => i.album),
	token('Year', 'Release year', (i) => i.year),
	token('Genre', 'First album genre, else the artist genre', (i) => i.genre),
	numberToken('Track', 'Track number', (i) => i.trackNumber),
	token('TrackTitle', 'Track title', (i) => i.trackTitle),
	numberToken('Disc', 'Disc number; empty on single-disc albums', (i) =>
		i.multiDisc ? (i.discNumber ?? 1) : null
	),
	token('AlbumType', 'Album, EP, Single...', (i) => i.albumType),
	token('Label', 'Record label', (i) => i.label),
	token('AudioCodec', 'FLAC, MP3, AAC...', (i) => i.audioCodec),
	token('Bitrate', 'Bitrate, e.g. 320kbps', (i) => i.bitrateKbps && `${i.bitrateKbps}kbps`),
	token('BitDepth', 'Bit depth, e.g. 24bit', (i) => i.bitDepth && `${i.bitDepth}bit`),
	token(
		'SampleRate',
		'Sample rate, e.g. 44.1kHz',
		(i) => i.sampleRateHz && `${i.sampleRateHz / 1000}kHz`
	),
	token('ArtistMbId', 'MusicBrainz artist id', (i) => i.artistMbId),
	token('AlbumMbId', 'MusicBrainz release group id', (i) => i.albumMbId),
	token('TrackMbId', 'MusicBrainz recording id', (i) => i.trackMbId)
];

export const musicTokenRegistry = new TokenRegistry();
musicTokenRegistry.registerAll(MUSIC_TOKENS);

export const musicTemplateEngine = new TemplateEngine(musicTokenRegistry);

export function musicTokenReference() {
	return MUSIC_TOKENS.map((definition) => ({
		token: `{${definition.name}${definition.supportsFormatSpec ? ':00' : ''}}`,
		description: definition.description
	}));
}

/** One path segment from a template. Empty string when nothing rendered. */
function renderSegment(format: string, info: MusicNamingInfo, config: NamingConfig): string {
	// A value may not add folders of its own ("AC/DC").
	const safe = Object.fromEntries(
		Object.entries(info).map(([key, value]) => [
			key,
			typeof value === 'string' ? value.replace(/[/\\]/g, '-') : value
		])
	) as MusicNamingInfo;
	const rendered = musicTemplateEngine
		.render(format, { title: safe.album ?? '', music: safe }, config)
		.replace(/\(\s*\)|\[\s*\]/g, '')
		.replace(/\s+/g, ' ')
		.replace(/^[\s-]+|[\s-]+$/g, '');
	return rendered ? sanitizeMusicSegment(rendered) : '';
}

/** `Artist/Album (Year)` under the root folder. */
export function musicAlbumFolder(info: MusicNamingInfo, config: NamingConfig): string {
	const segments = (format: string) =>
		format
			.split('/')
			.map((part) => renderSegment(part, info, config))
			.filter(Boolean);
	const artist = segments(config.musicArtistFolderFormat);
	const album = segments(config.musicAlbumFolderFormat);
	return join(
		...(artist.length ? artist : [sanitizeMusicSegment(info.albumArtist ?? '')]),
		...(album.length ? album : [sanitizeMusicSegment(info.album ?? '')])
	);
}

/**
 * A track's file name, or null when it cannot be named (no track number or
 * title), in which case the caller keeps the name the file already has.
 */
export function musicTrackFileName(
	info: MusicNamingInfo,
	extension: string,
	config: NamingConfig
): string | null {
	if (!info.trackNumber || !info.trackTitle) return null;
	const name = renderSegment(config.musicTrackFileFormat, info, config);
	return name ? `${name}${extension.toLowerCase()}` : null;
}
