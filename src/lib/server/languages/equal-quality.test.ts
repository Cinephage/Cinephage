import { describe, expect, it } from 'vitest';
import { getFileFacts, isEqualQuality } from './equal-quality';
import type { StreamInventory } from '#lib/types/playback.js';

const GB = 1e9;
const tracks = (...channels: Array<number | undefined>) =>
	({
		container: 'mkv',
		video: null,
		audio: channels.map((count, index) => ({
			index,
			codec: 'ac3',
			channels: count,
			default: index === 0,
			forced: false
		})),
		subtitle: []
	}) as StreamInventory;

interface Existing {
	name?: string;
	size?: number | null;
	channels?: Array<number | undefined>;
	hdr?: string;
	edition?: string;
	quality?: { resolution?: string; source?: string; hdr?: string };
	episodeIds?: string[];
}

function equal(
	existing: Existing,
	title: string,
	{
		size = 10 * GB,
		itemNames = ['Movie'],
		episodeCount = 1
	}: {
		size?: number;
		itemNames?: string[];
		episodeCount?: number;
	} = {}
) {
	const file = getFileFacts({
		relativePath: existing.name ?? 'Movie.2026.1080p.WEB-DL.DD5.1.H.264-AAA.mkv',
		size: existing.size === undefined ? 10 * GB : existing.size,
		quality: existing.quality,
		edition: existing.edition,
		episodeIds: existing.episodeIds,
		mediaInfo: { videoHdrFormat: existing.hdr, streams: tracks(...(existing.channels ?? [6])) }
	});
	return isEqualQuality(file, { title, size }, itemNames, episodeCount);
}

const from = (quality: string) => `Movie.2026.${quality}.DD5.1.x264-AAA`;
const to = (quality: string) => `Movie.2026.German.${quality}.DD5.1.x264-BBB`;

describe('isEqualQuality', () => {
	it.each([
		['the same', '1080p.WEB-DL', '1080p.WEB-DL', true],
		['a better source', '1080p.WEB-DL', '1080p.BluRay', true],
		['a higher resolution', '1080p.WEB-DL', '2160p.WEB-DL', true],
		['a bare WEB for a WEB-DL', '1080p.WEB-DL', '1080p.WEB', true],
		['a lower resolution', '1080p.WEB-DL', '720p.WEB-DL', false],
		['a WEBRip for a WEB-DL', '1080p.WEB-DL', '1080p.WEBRip', false],
		['a WEBRip for a bare WEB', '1080p.WEB', '1080p.WEBRip', false],
		['an HDRip for a WEB-DL', '1080p.WEB-DL', '1080p.HDRip', false],
		['an encode for a remux', '1080p.BluRay.REMUX', '1080p.BluRay', false],
		['a telesync for a remux', '1080p.BluRay.REMUX', '1080p.HDTS', false],
		['a cam for a cam', '1080p.CAM', '1080p.CAM', false],
		['a telesync for a cam', '1080p.CAM', '1080p.TS', false],
		['a screener for a DVD', '480p.DVDRip', '480p.DVDSCR', false],
		['an unknown source', '1080p.WEB-DL', '1080p', false],
		['a file of unknown source', '1080p', '1080p.WEB-DL', false],
		['a file of unknown resolution', 'WEB-DL', '1080p.WEB-DL', false]
	])('resolution and source: %s', (_label, before, after, expected) => {
		expect(equal({ name: from(before) }, to(after))).toBe(expected);
	});

	it('takes the stored quality of a file over its name', () => {
		const quality = { resolution: '1080p', source: 'bluray' };
		expect(equal({ name: 'Movie (2026).mkv', quality }, to('1080p.BluRay'))).toBe(true);
		expect(equal({ name: 'Movie (2026).mkv', quality }, to('1080p.WEB-DL'))).toBe(false);
	});

	it.each([
		['a 2D file by 3D', '', '.3D.HSBS', false],
		['a 2D file by a frame packing alone', '', '.Half-OU', false],
		['a 3D file by 2D', '.3D', '', false],
		['3D by 3D', '.3D', '.3D.HSBS', true],
		['an extended cut by one without a name', '.Extended', '', false],
		['a cut without a name by an extended one', '', '.EXTENDED.CUT', false],
		['an extended cut by an extended one', '.Extended', '.EXTENDED.CUT', true],
		['a theatrical cut by an extended one', '.Theatrical', '.Extended', false],
		['two editions by one of them', '.Extended.Remastered', '.Extended', false],
		['a file by an upscale', '', '.AI.Upscaled', false],
		['an upscale by a real one', '.Upscaled', '', true],
		['an upscale by an upscale', '.Upscaled', '.Upscale', true]
	])('version: replaces %s', (_label, before, after, expected) => {
		const name = from('1080p.BluRay').replace('.1080p', `${before}.1080p`);
		expect(equal({ name }, to('1080p.BluRay').replace('.1080p', `${after}.1080p`))).toBe(expected);
	});

	it('knows the edition of a renamed file from its record', () => {
		const file = { name: 'Movie.1080p.BluRay.mkv', edition: 'Extended' };
		expect(equal(file, to('1080p.BluRay'))).toBe(false);
		expect(equal(file, to('Extended.1080p.BluRay'))).toBe(true);
	});

	it('reads the HDR10 layer from the name when the probe only reports Dolby Vision', () => {
		const file = { name: from('2160p.WEB-DL.DV.HDR'), hdr: 'Dolby Vision' };
		expect(equal(file, to('2160p.WEB-DL.DV'))).toBe(false);
		expect(equal(file, to('2160p.WEB-DL.DV.HDR'))).toBe(true);
	});

	it.each([
		['nothing', undefined, '', true],
		['an HDR10 file by HDR', 'HDR10', '.HDR', true],
		['an HDR10 file by HDR10+', 'HDR10', '.HDR10Plus', true],
		['an HDR10 file by SDR', 'HDR10', '', false],
		['an HDR10+ file by HDR10', 'HDR10+', '.HDR10', false],
		['Dolby Vision over HDR10 by HDR10', 'Dolby Vision HDR10', '.HDR10', false],
		['Dolby Vision over HDR10 by Dolby Vision alone', 'Dolby Vision HDR10', '.DV', false],
		['Dolby Vision over HDR10 by the same', 'Dolby Vision HDR10', '.DV.HDR', true]
	])('HDR: replaces %s', (_label, hdr, tag, expected) => {
		expect(equal({ name: from('2160p.WEB-DL'), hdr }, to(`2160p.WEB-DL${tag}`))).toBe(expected);
	});

	it.each([
		['5.1 by 5.1', [2, 6], 'DD5.1', true],
		['5.1 by 7.1', [6], 'TrueHD.7.1', true],
		['5.1 by 2.0', [6], 'DDP2.0', false],
		['7.1 by 5.1', [8, 2], 'DD5.1', false],
		['5.1 by 5.1 in the short form', [6], 'DDP51', true],
		['5.1 by 2.0 in the short form', [6], 'DD20', false],
		['stereo by stereo', [2], 'AAC2.0', true],
		['a title without channels', [6], 'DTS', false],
		['a track without channels', [2, undefined], 'DD5.1', false],
		['a file without tracks', [], 'DD5.1', false]
	])('audio channels: %s', (_label, channels, audio, expected) => {
		const title = `Movie.2026.German.1080p.WEB-DL.${audio}.H.264-BBB`;
		expect(equal({ channels }, title)).toBe(expected);
	});

	it.each([
		['half the size', 10 * GB, 5 * GB, true],
		['less than half', 20 * GB, 1 * GB, false],
		['an unknown size of the file', null, 5 * GB, false],
		['an unknown size of the release', 10 * GB, 0, false]
	])('size: %s', (_label, before, after, expected) => {
		expect(equal({ size: before }, to('1080p.WEB-DL'), { size: after })).toBe(expected);
	});

	it('compares the size of a pack per episode', () => {
		const pack = to('1080p.WEB-DL');
		expect(equal({ size: 2 * GB }, pack, { size: 8 * GB, episodeCount: 8 })).toBe(true);
		expect(equal({ size: 2 * GB }, pack, { size: 4 * GB, episodeCount: 8 })).toBe(false);
		const twoEpisodes = { size: 4 * GB, episodeIds: ['a', 'b'] };
		expect(equal(twoEpisodes, pack, { size: 8 * GB, episodeCount: 8 })).toBe(true);
	});

	it.each([
		'German.LD',
		'German.MD',
		'German.DL.LD',
		'German.AC3LD',
		'German.AC3.MD',
		'German.Line.Dubbed',
		'German.MicDubbed',
		'German.HQLine'
	])('refuses a recorded dub: %s', (tag) => {
		expect(equal({}, `Movie.2026.${tag}.1080p.WEB-DL.DD5.1.H.264-BBB`)).toBe(false);
	});

	it('does not read a word of the item name as a recorded dub', () => {
		const title = 'Walk.the.Line.2005.German.1080p.WEB-DL.DD5.1.H.264-BBB';
		expect(equal({}, title, { itemNames: ['Walk the Line'] })).toBe(true);
		expect(equal({}, title.replace('German', 'German.LD'), { itemNames: ['Walk the Line'] })).toBe(
			false
		);
	});
});
