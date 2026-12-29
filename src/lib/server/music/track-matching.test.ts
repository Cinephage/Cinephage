import { describe, it, expect } from 'vitest';
import {
	findTitleMoves,
	isAnotherSong,
	isPlaceholderTitle,
	matchFilesToTracks,
	normalizeBarcode,
	normalizeForMatch,
	parseFileName,
	type AudioFileRef,
	type TrackRef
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

describe('findTitleMoves', () => {
	const albumOf = (...titles: string[]): TrackRef[] =>
		titles.map((title, index) => ({
			id: `1-${index + 1}`,
			discNumber: 1,
			trackNumber: index + 1,
			title,
			duration: 200 + 30 * index
		}));
	const ALBUM = albumOf('Opening Bell', 'Paper Boats', 'Glass Harbour');
	/** A file with the number 1 that is as long as the third track. */
	const file = (title: string | null, more: Partial<AudioFileRef> = {}): AudioFileRef => ({
		discNumber: null,
		trackNumber: 1,
		title,
		fileName: `01 - ${title}.flac`,
		duration: 260,
		...more
	});
	const SINGLE = file('Glass Harbour');
	/** The track each moved file is moved to. */
	const moves = (files: AudioFileRef[], tracks = ALBUM) =>
		findTitleMoves(files, tracks, matchFilesToTracks(files, tracks).matches).map(
			(move) => `${move.file.title} to ${move.named.id}`
		);

	it('moves a file to the track its title names, and says which track had its number', () => {
		const { matches } = matchFilesToTracks([SINGLE], ALBUM);

		expect(matches).toEqual([{ file: SINGLE, trackId: '1-1' }]);
		expect(findTitleMoves([SINGLE], ALBUM, matches)).toEqual([
			{ file: SINGLE, numbered: ALBUM[0], named: ALBUM[2] }
		]);
	});

	it('leaves a file on its number when the title is that of the track there', () => {
		expect(moves([file('Opening Bell', { duration: 200 })])).toEqual([]);
		expect(moves([file('Opening Bell (Remastered 2015)', { duration: 200 })])).toEqual([]);
	});

	it.each([
		['GLASS HARBOUR!', 'Glass Harbour'],
		['Talve Moriere', 'Talvé Morière'],
		['Talvé Morière', 'Talve Moriere'],
		['C#', 'C#'],
		['パス', 'パス'],
		['Мой', 'Мой']
	])('takes the title "%s" for the track "%s"', (title, track) => {
		expect(moves([file(title)], albumOf('Opening Bell', 'Paper Boats', track))).toHaveLength(1);
	});

	it.each([
		['Now Here', 'Nowhere'],
		['Low Tide 1, 2', 'Low Tide 12'],
		['C', 'C#'],
		['Bell Harbour', 'Bell & Harbour'],
		['50 Boats', '50% Boats'],
		['Low Tide', 'Low Tide*'],
		['Bell Dusk', 'Bell @ Dusk'],
		['パス', 'バス'],
		['दिल', 'दाल'],
		['Мои', 'Мой'],
		['Talvé Morière', 'Talvé Morîere'],
		['Glass Harbour', 'Glass Harbour (Live)'],
		['Glass Harbour (Live)', 'Glass Harbour'],
		['Glass Harbour', 'Glass Harbour Reprise']
	])('does not take the title "%s" for the track "%s"', (title, track) => {
		expect(moves([file(title)], albumOf('Opening Bell', 'Paper Boats', track))).toEqual([]);
	});

	it('does not choose between two tracks with the same title', () => {
		const second = { ...ALBUM[2], id: '2-1', discNumber: 2 };

		expect(moves([SINGLE], [...ALBUM, second])).toEqual([]);
		expect(moves([SINGLE], [...ALBUM, { ...second, duration: 300 }])).toEqual([]);
	});

	it('does not look on another disc than the file says', () => {
		const second = albumOf('Copper Finch', 'Night Ferry', 'Harbour Lights');
		const tracks = [
			...ALBUM.slice(0, 2),
			...second.map((track) => ({ ...track, id: `2-${track.trackNumber}`, discNumber: 2 }))
		];

		expect(moves([file('Harbour Lights')], tracks)).toEqual(['Harbour Lights to 2-3']);
		expect(moves([file('Harbour Lights', { discNumber: 2 })], tracks)).toHaveLength(1);
		expect(moves([file('Harbour Lights', { discNumber: 1 })], tracks)).toEqual([]);
	});

	it('takes a track without a disc for one of the first', () => {
		const tracks = ALBUM.map((track) => ({ ...track, discNumber: null }));

		expect(moves([file('Glass Harbour', { discNumber: 1 })], tracks)).toHaveLength(1);
		expect(moves([file('Glass Harbour', { discNumber: 2 })], tracks)).toEqual([]);
	});

	it('compares a file with the track of its number on its own disc', () => {
		const single = file('Harbour Lights', { discNumber: 2 });
		const second = albumOf('Copper Finch', 'Night Ferry', 'Harbour Lights').map((track) => ({
			...track,
			id: `2-${track.trackNumber}`,
			discNumber: 2
		}));

		// As long as the first track of the first disc, or as that of the second.
		const first = [{ ...ALBUM[0], duration: 260 }, ...second];
		expect(moves([single], first)).toEqual(['Harbour Lights to 2-3']);
		const other = [ALBUM[0], { ...second[0], duration: 260 }, ...second.slice(1)];
		expect(moves([single], other)).toEqual([]);
	});

	it('compares a file without a number with no track, also when one has none', () => {
		const [first, ...others] = albumOf('Opening Bell', 'C', 'C#');
		const tracks = [{ ...first, trackNumber: null, duration: 260 }, ...others];
		const sharp = file('C#', { trackNumber: null, fileName: 'C#.flac' });

		expect(moves([sharp], tracks)).toEqual(['C# to 1-3']);
	});

	it('leaves a track to the file that has its number', () => {
		const third = file('Harbour Demo', { trackNumber: 3 });

		expect(moves([SINGLE, third])).toEqual([]);
		expect(moves([third, SINGLE])).toEqual([]);
	});

	it('does not give the number of a moved file to the next one', () => {
		const files = [SINGLE, file('Harbour Demo', { fileName: '01b - Harbour Demo.flac' })];
		const { matches, unmatched } = matchFilesToTracks(files, ALBUM);

		expect(findTitleMoves(files, ALBUM, matches)).toHaveLength(1);
		expect(unmatched).toEqual([files[1]]);
	});

	it.each([null, '', '???', 'Track 2'])(
		'moves nothing beside a file with the title %j',
		(title) => {
			expect(moves([SINGLE, file(title, { trackNumber: 2 })])).toEqual([]);
		}
	);

	it('leaves a file whose title differs only in a note from that of the track with its number', () => {
		const tracks = albumOf('Glass Harbour', 'Paper Boats', 'Glass Harbour (Live)');

		expect(moves([file('Glass Harbour (Live)')], tracks)).toEqual([]);
	});

	it('leaves a title that is short for the one of the track with the number', () => {
		const tracks = albumOf('Glass Harbour - Instrumental', 'Paper Boats', 'Glass Harbour');

		expect(moves([SINGLE], tracks)).toEqual([]);
		const theme = albumOf('Theme from Glass Harbour', 'Paper Boats', 'Glass Harbour');
		expect(moves([SINGLE], theme)).toEqual([]);
	});

	it('needs a length for the file and for both tracks', () => {
		expect(moves([file('Glass Harbour', { duration: null })])).toEqual([]);
		expect(moves([file('Glass Harbour', { duration: undefined })])).toEqual([]);
		const third = [ALBUM[0], ALBUM[1], { ...ALBUM[2], duration: null }];
		expect(moves([SINGLE], third)).toEqual([]);
		expect(moves([file('Glass Harbour', { duration: null })], third)).toEqual([]);
		expect(moves([SINGLE], [{ ...ALBUM[0], duration: null }, ...ALBUM.slice(1)])).toEqual([]);
	});

	it('allows for 15 seconds between two editions of a song', () => {
		expect(moves([file('Glass Harbour', { duration: 275 })])).toHaveLength(1);
		expect(moves([file('Glass Harbour', { duration: 245 })])).toHaveLength(1);
		expect(moves([file('Glass Harbour', { duration: 276 })])).toEqual([]);
	});

	it.each([
		{ length: 244, moved: 1 },
		{ length: 245, moved: 0 },
		// The named track is closer, but two songs can be nearly as long.
		{ length: 262, moved: 0 },
		{ length: 275, moved: 0 },
		{ length: 276, moved: 1 }
	])(
		'needs a length that the track with the number cannot have: $length s for 260 s',
		({ length, moved }) => {
			const tracks = [{ ...ALBUM[0], duration: length }, ...ALBUM.slice(1)];

			expect(moves([SINGLE], tracks)).toHaveLength(moved);
		}
	);

	it('needs that length also when only the name of the file has the number', () => {
		const untagged = file('Glass Harbour', { trackNumber: null });

		expect(moves([untagged])).toHaveLength(1);
		expect(moves([untagged], [{ ...ALBUM[0], duration: 250 }, ...ALBUM.slice(1)])).toEqual([]);
	});

	it('leaves a file whose name is that of another song', () => {
		expect(moves([file('Glass Harbour', { fileName: '01 - Opening Bell.flac' })])).toEqual([]);
		expect(moves([file('Glass Harbour', { fileName: 'track.flac' })])).toEqual([]);
		// "Welcome" ends with the letters of "Come", but it is another song.
		expect(
			moves([file('Come', { fileName: '01 - Welcome.flac' })], albumOf('Opening', 'Paper', 'Come'))
		).toEqual([]);
		expect(
			moves([file('Come', { fileName: '01 - Come.flac' })], albumOf('Opening', 'Paper', 'Come'))
		).toHaveLength(1);
		// The name says which recording it is, and the title does not.
		expect(moves([file('Glass Harbour', { fileName: '01 - Glass Harbour (Demo).flac' })])).toEqual(
			[]
		);
	});

	it('reads the name without the folder, and with the artist before the song', () => {
		expect(
			moves([file('Glass Harbour', { fileName: 'CD1/01 - Glass Harbour.flac' })])
		).toHaveLength(1);
		expect(moves([file('Glass Harbour', { fileName: 'Glass Harbour/01.flac' })])).toEqual([]);
		expect(
			moves([file('Glass Harbour', { fileName: '01-the_paper_lanterns-glass_harbour.flac' })])
		).toHaveLength(1);
	});

	it('finds the song in the name of a release, unless the track with the number is in it too', () => {
		const release = (name: string) => file('Glass Harbour', { fileName: name, releaseNamed: true });

		expect(moves([release('The Paper Lanterns - Glass Harbour (2015) [FLAC].flac')])).toHaveLength(
			1
		);
		expect(moves([release('The Paper Lanterns - Paper Boats (2015) [FLAC].flac')])).toEqual([]);
		expect(moves([release('The Paper Lanterns - Opening Bell, Glass Harbour.flac')])).toEqual([]);
	});

	it('takes the one of two files with a title that is as long as the track', () => {
		const other = file('Glass Harbour', { trackNumber: 2, duration: 250 });

		expect(moves([SINGLE, other])).toEqual(['Glass Harbour to 1-3']);
		expect(moves([other, SINGLE])).toEqual(['Glass Harbour to 1-3']);
		expect(moves([SINGLE, { ...other, duration: 260 }])).toEqual([]);

		const accents = albumOf('Opening Bell', 'Paper Boats', 'Café');
		expect(moves([file('Café')], accents)).toHaveLength(1);
		expect(moves([file('Café'), file('Cafe', { trackNumber: 2 })], accents)).toEqual([]);
	});

	it('leaves the track to another version of the song that fits it as well', () => {
		const album = file('Glass Harbour (Album Version)', { trackNumber: 2, duration: 260 });

		expect(moves([file('Glass Harbour', { duration: 255 }), album])).toEqual([]);
	});

	it('leaves a file that is as long as another version of the song on the album', () => {
		const live = { ...ALBUM[2], id: '1-4', trackNumber: 4, title: 'Glass Harbour (Live)' };
		const album = (duration: number | null) => [...ALBUM, { ...live, duration }];
		const plain = file('Glass Harbour', { duration: 255 });

		expect(moves([plain], album(254))).toEqual([]);
		expect(moves([plain], album(250))).toEqual([]);
		expect(moves([plain], album(249))).toEqual(['Glass Harbour to 1-3']);
		expect(moves([plain], album(null))).toEqual(['Glass Harbour to 1-3']);
	});

	it('moves a file that was matched by a part of its title', () => {
		const tracks = albumOf('Opening Bell', 'C', 'C#');
		const sharp = file('C#', { trackNumber: 9 });

		expect(matchFilesToTracks([sharp], tracks).matches).toEqual([{ file: sharp, trackId: '1-2' }]);
		expect(moves([sharp], tracks)).toEqual(['C# to 1-3']);
	});

	it('finds a title that the match itself cannot read, for a file whose number no track has', () => {
		const tracks = albumOf('Opening Bell', 'Paper Boats', 'Ø');
		const single = file('Ø', { trackNumber: 9 });

		expect(matchFilesToTracks([single], tracks).unmatched).toEqual([single]);
		expect(moves([single], tracks)).toEqual(['Ø to 1-3']);
		expect(moves([{ ...single, fileName: '09 - Opening Bell.flac' }], tracks)).toEqual([]);
	});
});
