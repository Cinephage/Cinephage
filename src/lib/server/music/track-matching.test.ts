import { describe, it, expect } from 'vitest';
import {
	isAnotherSong,
	isPlaceholderTitle,
	matchFilesToTracks,
	normalizeBarcode,
	normalizeForMatch,
	parseFileName
} from './track-matching.js';

const tracks = [
	{ id: 't1', discNumber: 1, trackNumber: 1, title: 'One More Time' },
	{ id: 't2', discNumber: 1, trackNumber: 2, title: 'Aerodynamic' },
	{ id: 't3', discNumber: 1, trackNumber: 3, title: 'Digital Love' },
	{ id: 't4', discNumber: 2, trackNumber: 1, title: 'Bonus Track' }
];

describe('parseFileName', () => {
	it('reads a numbered file name', () => {
		expect(parseFileName('01 - One More Time.flac')).toEqual({
			trackNumber: 1,
			title: 'One More Time'
		});
		expect(parseFileName('02. Aerodynamic.mp3')).toEqual({
			trackNumber: 2,
			title: 'Aerodynamic'
		});
	});

	it('ignores an unnumbered name', () => {
		expect(parseFileName('Digital Love.flac')).toEqual({
			trackNumber: null,
			title: 'Digital Love'
		});
	});
});

describe('normalizeBarcode', () => {
	it('normalizes a barcode to its bare digits regardless of EAN/UPC encoding', () => {
		// Deezer's EAN-13 and MusicBrainz's UPC-12 for the same release.
		expect(normalizeBarcode('0886443927087')).toBe(normalizeBarcode('886443927087'));
		expect(normalizeBarcode('886443927087')).toBe('886443927087');
		// Punctuation some releases are entered with is not part of the identity.
		expect(normalizeBarcode('8 86443-927087')).toBe('886443927087');
		expect(normalizeBarcode(null)).toBeNull();
		expect(normalizeBarcode('')).toBeNull();
		// All zeros/punctuation must not collapse to an empty string that then
		// matches every other barcode-less album.
		expect(normalizeBarcode('000')).toBeNull();
	});
});

describe('normalizeForMatch', () => {
	it('ignores case, punctuation and accents', () => {
		expect(normalizeForMatch('Beyoncé - Halo!')).toBe('beyonce halo');
	});
});

describe('isAnotherSong', () => {
	it.each([
		['Glass Harbour', 'Opening Bell'],
		['Glass Harbour', 'Glass Harbour Reprise'],
		['Glass Harbour (Part 1)', 'Glass Harbour (Part 2)'],
		['Glass Harbour (Live)', 'Glass Harbour (Radio Edit)'],
		['(Intro)', 'Glass Harbour'],
		['Anniversary', 'Glass Harbour'],
		['Ft. Harbour', 'Glass Harbour'],
		['1999 - Remastered', 'Glass Harbour'],
		['Bonus Edition', 'Glass Harbour'],
		['Стеклянная гавань', 'Бумажные лодки'],
		['ガラスの港', '紙の船'],
		['Стеклянная гавань 2', 'Бумажные лодки 2'],
		['Glass Harbour (Part 1)', 'Glass Harbour, Part 2 (2015 Remaster)'],
		['Glass Harbour (Pt. 1)', 'Glass Harbour, Part 2'],
		['Glass Harbour', 'Glass Harbour, Part 1'],
		['Glass Harbour, Part 12', 'Glass Harbour, Part 1 (2) [Remastered]'],
		['Glass Harbour (Part 1)', 'Glass Harbour, Part 1 (Live)'],
		['Glass Harbour (1999)', 'Glass Harbour (2015)'],
		['Sixty Ft. Wave (Part 1)', 'Sixty, Part 1'],
		['Happy Anniversary (Part 1)', 'Happy, Part 1'],
		['Remaster (Part 1)', 'Part 1'],
		['PT Boat', 'Part Boat'],
		['★ - Remastered', '☆ - 2015 Remaster']
	])('tells "%s" from "%s"', (a, b) => {
		expect(isAnotherSong(a, b)).toBe(true);
		expect(isAnotherSong(b, a)).toBe(true);
	});

	it.each([
		['Glass Harbour', 'GLASS HARBOUR'],
		['Café Harbour', 'Cafe Harbour'],
		["Don't Look Back!", 'Dont Look Back'],
		['(Out On) The Quay', 'Out On The Quay'],
		["Don't Look (Back)", 'Dont Look Back'],
		['Glass Harbour (Part 1)', 'Glass Harbour, Part 1'],
		['Glass Harbour (Part 1)', 'Glass Harbour, Part 1 (2015 Remaster)'],
		['Glass Harbour (Part 1)', 'Glass Harbour - Part 1 - Remastered 2015'],
		['Glass Harbour, Part 1', 'Glass Harbour (Part 1) [Remastered]'],
		['Glass Harbour, Pt. 1', 'Glass Harbour, Part 1'],
		['Glass Harbour (Pt.1)', 'Glass Harbour, Part 1 - 2015 Remaster'],
		['Glass Harbour (Part 1)', 'Glass Harbour, Part 1 – 2015 Remaster'],
		['Glass Harbour, Pt. II', 'Glass Harbour (Part II)'],
		['Glass Harbour (Pts. 1 & 2)', 'Glass Harbour, Parts 1 & 2'],
		['Glass Harbour (No. 2)', 'Glass Harbour No. 2 (2015 Remaster)'],
		['Glass Harbour (Live)', 'Glass Harbour - Live (2015 Remaster)'],
		['Стеклянная гавань (Часть 1)', 'Стеклянная гавань, часть 1 (Remastered)'],
		['Glass Harbour (Live)', 'Glass Harbour - Live'],
		['Glass Harbour (Live)', 'Glass Harbour (Live'],
		['Anniversary (Live)', 'Anniversary'],
		['Glass Harbour', 'Glass Harbour (Remastered 2015)'],
		['Glass Harbour', 'Glass Harbour - Remastered 2015'],
		['Glass Harbour', 'Glass Harbour - 2015 Remaster'],
		['Glass Harbour', 'Glass Harbour [Bonus Track]'],
		['Glass Harbour (Album Version)', 'Glass Harbour (2015 Remaster)'],
		['Glass Harbour', 'Glass Harbour (Album Version)'],
		['Glass Harbour', 'Glass Harbour - Deluxe Edition'],
		['Glass Harbour', 'Glass Harbour feat. Copper Finch'],
		['Glass Harbour', 'Glass Harbour ft. Copper Finch'],
		['Glass Harbour', 'Glass Harbour featuring Copper Finch'],
		['Glass Harbour (feat. Copper Finch)', 'Glass Harbour (Album Version)'],
		['(Intro)', 'Intro'],
		['Стеклянная гавань', 'СТЕКЛЯННАЯ ГАВАНЬ (Remastered)']
	])('takes "%s" and "%s" for one song', (a, b) => {
		expect(isAnotherSong(a, b)).toBe(false);
		expect(isAnotherSong(b, a)).toBe(false);
	});

	it.each(['', '...'])('says nothing about the title "%s"', (title) => {
		expect(isAnotherSong(title, 'Glass Harbour')).toBe(false);
	});

	// The same song, spelled in a way that is not worth a rule: the file stays.
	it.each([
		['Glass Harbour, Part I', 'Glass Harbour, Part 1'],
		['Glass Harbour (Part 1)', 'Glass Harbour, Part 1 (Album Version)'],
		['Glass Harbour (Part 1)', 'Glass Harbour, Part 1 (feat. Copper Finch)'],
		['Glass Harbour (Part 1)', 'Glass Harbour, Part 1 (2015)'],
		['Bell & Boat', 'Bell and Boat'],
		['Glass Harbour', 'Glas Harbour'],
		['Colour of Glass', 'Color of Glass'],
		['The Glass Harbour', 'Glass Harbour'],
		['Bjørn', 'Bjorn'],
		['Glass Harbour', 'Glass Harbour - Radio Edit'],
		['Glass Harbour (Album Version)', 'Glass Harbour (LP Version)'],
		['Glass Harbour (Mono)', 'Glass Harbour (Stereo)'],
		['Стеклянная гавань', 'Steklyannaya gavan']
	])('does not see that "%s" is "%s"', (a, b) => {
		expect(isAnotherSong(a, b)).toBe(true);
	});
});

describe('isPlaceholderTitle', () => {
	it.each(['Track 01', 'track 1', 'Track', 'AudioTrack 01', 'Audio Track 1', 'Unknown', '', null])(
		'finds no song in %j',
		(tag) => expect(isPlaceholderTitle(tag)).toBe(true)
	);

	it.each(['Track of Glass', 'The Unknown Harbour', 'Soundtrack 1', '1999'])(
		'finds a song in "%s"',
		(tag) => expect(isPlaceholderTitle(tag)).toBe(false)
	);
});

describe('matchFilesToTracks', () => {
	it('matches by disc and track number from tags', () => {
		const { matches, unmatched } = matchFilesToTracks(
			[
				{ discNumber: 1, trackNumber: 3, title: 'Digital Love', fileName: 'any.flac' },
				{ discNumber: 2, trackNumber: 1, title: 'Bonus Track', fileName: 'any2.flac' }
			],
			tracks
		);

		expect(matches).toEqual([
			{ file: expect.objectContaining({ trackNumber: 3 }), trackId: 't3' },
			{ file: expect.objectContaining({ discNumber: 2 }), trackId: 't4' }
		]);
		expect(unmatched).toHaveLength(0);
	});

	it('falls back to the number in the file name when tags are empty', () => {
		const { matches } = matchFilesToTracks(
			[{ discNumber: null, trackNumber: null, title: null, fileName: '02 - Aerodynamic.flac' }],
			tracks
		);

		expect(matches.map((match) => match.trackId)).toEqual(['t2']);
	});

	it('falls back to the title when there is no usable number', () => {
		const { matches } = matchFilesToTracks(
			[{ discNumber: null, trackNumber: null, title: 'digital love', fileName: 'x.flac' }],
			tracks
		);

		expect(matches.map((match) => match.trackId)).toEqual(['t3']);
	});

	it('never assigns one track to two files and keeps extras as unmatched', () => {
		const { matches, unmatched } = matchFilesToTracks(
			[
				{ discNumber: 1, trackNumber: 1, title: 'One More Time', fileName: 'a.flac' },
				{ discNumber: 1, trackNumber: 1, title: 'One More Time', fileName: 'b.flac' },
				{ discNumber: null, trackNumber: null, title: 'Interview', fileName: 'c.flac' }
			],
			tracks
		);

		// One track, one file: the second copy is an extra file of the album, kept
		// and copied, but it is not another copy of the track.
		expect(matches).toHaveLength(1);
		expect(matches[0].trackId).toBe('t1');
		expect(unmatched.map((file) => file.fileName)).toEqual(['b.flac', 'c.flac']);
	});
});
