import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmod, mkdir, mkdtemp, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
	findDisc,
	findFaultWithoutCandidates,
	hasOnlyJunk,
	hasOnlyOtherEpisodes,
	isDiscStructure,
	isDownloadAllThere,
	isMainVideoBesideDisc,
	listDownloadedFiles,
	type Disc,
	type DownloadedFile
} from './release-fault';

const MB = 1024 * 1024;

const video = (relativePath: string, sizeMb: number): DownloadedFile => ({
	relativePath,
	size: sizeMb * MB,
	isVideo: true
});
const other = (relativePath: string, sizeMb: number): DownloadedFile => ({
	relativePath,
	size: sizeMb * MB,
	isVideo: false
});

const MOVIE = { releaseTitle: 'Example.Movie.2024.1080p.WEB-DL-GROUP', isSeries: false };
const EPISODE = { releaseTitle: 'Example.Show.S01E02.1080p.WEB-DL-GROUP', isSeries: true };

describe('findFaultWithoutCandidates', () => {
	it.each([
		['only small non-video files', [other('info.nfo', 0.01), other('cover.jpg', 1)], 'no_video'],
		[
			'only a small sample',
			[video('Sample/a-sample.mkv', 30), other('a.nfo', 0)],
			'video_too_small'
		],
		['a video under the size floor', [video('movie.mkv', 49)], 'video_too_small'],
		['a tiny extra', [video('Extras/clip.mkv', 5)], 'video_too_small'],
		['a program padded to size', [other('Movie.2024.exe', 700), other('a.nfo', 0)], 'only_junk'],
		['a padded text', [other('Password.txt', 700), other('cover.JPG', 1)], 'only_junk']
	] as const)('names the fault: %s', (_name, files, fault) => {
		expect(findFaultWithoutCandidates(files, MOVIE)).toBe(fault);
	});

	it.each([
		['an empty folder', []],
		['a disc image', [other('movie.iso', 4000)]],
		['a disc folder next to a menu', [video('VIDEO_TS/VTS_01_1.VOB', 900), other('a.IFO', 0.1)]],
		['a large file of unknown type', [other('abc123.bin', 700), video('sample.mkv', 20)]],
		['many small parts under random names', [other('a.x1', 6), other('b.x2', 6)]],
		['a sample by name in the size of a short film', [video('Sample/movie-sample.mkv', 60)]],
		['a file with a sample name in the size of a film', [video('movie-sample.mkv', 4000)]],
		['a full-size file with an extras word in its name', [video('The.Bonus.mkv', 4000)]],
		['a .strm stub', [video('movie.strm', 0)]],
		['a file the importer would accept', [video('movie.mkv', 50)]]
	] as const)('stays unknown: %s', (_name, files) => {
		expect(findFaultWithoutCandidates(files, MOVIE)).toBeNull();
	});

	it('does not take the word sample in an episode title as proof', () => {
		const files = [video('Example.Show.S01E02.The.Sample.720p.mkv', 200)];
		expect(findFaultWithoutCandidates(files, EPISODE)).toBeNull();
	});

	it('uses the size floor of an episode for a series', () => {
		// A short episode under an obfuscated name is not a bad release.
		expect(findFaultWithoutCandidates([video('a1b2c3.mkv', 40)], EPISODE)).toBeNull();
		expect(findFaultWithoutCandidates([video('a1b2c3.mkv', 10)], EPISODE)).toBeNull();
		expect(findFaultWithoutCandidates([video('a1b2c3.mkv', 9)], EPISODE)).toBe('video_too_small');
	});
});

describe('hasOnlyJunk', () => {
	it.each(['a.exe', 'a.lnk', 'a.scr', 'a.zipx', 'a.txt', 'a.url', 'a.html', 'Sub/A.JPG'])(
		'knows %s as a file that cannot hold a video',
		(name) => {
			expect(hasOnlyJunk([other(name, 700)])).toBe(true);
		}
	);

	it.each([
		['a video extension, however small', video('movie.mkv', 0.1)],
		['a video without an extension', video('a1b2c3', 700)],
		['a .strm stub', video('movie.strm', 0)],
		['a RAR archive', other('movie.rar', 1)],
		['a RAR volume', other('movie.r00', 1)],
		['a split part', other('movie.001', 1)],
		['a ZIP archive', other('movie.zip', 1)],
		['a 7z archive', other('movie.7z', 1)],
		['parity data', other('movie.vol00+01.par2', 1)],
		['a disc image', other('movie.iso', 1)],
		['a disc image of another kind', other('movie.img', 1)],
		['a file of a DVD folder', other('VIDEO_TS/VIDEO_TS.IFO', 0.1)],
		['a file of a Blu-ray folder', other('BDMV/index.bdmv', 0.1)],
		['an obfuscated name', other('a1b2c3d4e5', 1)],
		['an obfuscated name with an extension', other('a1b2c3.bin', 1)],
		['audio', other('soundtrack.flac', 30)],
		['a video or unreadable file called junk', { ...other('a.txt', 1), contradictsName: true }]
	] as const)('is false as soon as there is %s', (_name, file) => {
		const files = [other('setup.exe', 700), file];
		expect(hasOnlyJunk(files)).toBe(false);
		expect(findFaultWithoutCandidates(files, MOVIE)).toBeNull();
	});

	it('is false for an empty folder', () => {
		expect(hasOnlyJunk([])).toBe(false);
	});
});

describe('findDisc', () => {
	const parts = (isSeries: boolean, files: Record<string, number>) =>
		[
			...(findDisc(
				Object.entries(files).map(([name, sizeMb]) => video(name, sizeMb)),
				isSeries
			)?.files ?? [])
		].sort();

	it('takes every file of a DVD whose title is cut, menus and extras too', () => {
		const files = {
			'VIDEO_TS/VIDEO_TS.VOB': 60,
			'VIDEO_TS/VTS_01_0.VOB': 80,
			'VIDEO_TS/VTS_01_1.VOB': 1024,
			'VIDEO_TS/VTS_01_2.VOB': 3,
			'VIDEO_TS/VTS_02_1.VOB': 300
		};
		expect(parts(false, files)).toEqual(Object.keys(files).sort());
	});

	it('does not need the folder name or upper case', () => {
		expect(parts(false, { 'vts_01_1.vob': 1024, 'vts_01_2.vob': 900 })).toHaveLength(2);
	});

	it('leaves a video next to the DVD alone', () => {
		expect(parts(false, { 'film.mkv': 900, 'VTS_01_1.VOB': 1024, 'VTS_01_2.VOB': 900 })).toEqual([
			'VTS_01_1.VOB',
			'VTS_01_2.VOB'
		]);
	});

	it('ignores a DVD among the extras', () => {
		const files = { 'Extras/VIDEO_TS/VTS_01_1.VOB': 1024, 'Extras/VIDEO_TS/VTS_01_2.VOB': 1024 };
		expect(parts(false, files)).toEqual([]);
		expect(parts(true, files)).toEqual([]);
	});

	it('adds up the files of a title and notices a missing one', () => {
		const disc = (files: DownloadedFile[]) => findDisc(files, false);
		const files = [video('VTS_01_1.VOB', 1024), video('VTS_01_2.VOB', 1000)];
		expect(disc(files)).toMatchObject({ mainSize: 2024 * MB, complete: true });
		expect(disc([files[0], video('VTS_01_3.VOB', 1000)])).toMatchObject({ complete: false });
	});

	it.each([
		['one .vob under its own name', { 'Example.Movie.1999.vob': 1100 }],
		['several .vob under other names', { 'a.vob': 1100, 'b.vob': 1100 }],
		['a title in one file with its menu', { 'VTS_01_0.VOB': 80, 'VTS_01_1.VOB': 900 }],
		['titles in one file each', { 'VTS_01_1.VOB': 900, 'VTS_02_1.VOB': 200 }],
		['one title each on two discs', { 'D1/VTS_01_1.VOB': 900, 'D2/VTS_01_1.VOB': 900 }],
		['a Blu-ray folder', { 'BDMV/STREAM/00800.m2ts': 20000, 'BDMV/STREAM/00801.m2ts': 20000 }]
	])('finds nothing for a movie in %s', (_name, files) => {
		expect(parts(false, files as Record<string, number>)).toEqual([]);
	});

	it('takes a DVD with several titles when it is for episodes', () => {
		expect(parts(true, { 'VTS_01_1.VOB': 900, 'VTS_02_1.VOB': 900 })).toHaveLength(2);
		// The second is too small to be an episode.
		expect(parts(true, { 'VTS_01_1.VOB': 900, 'VTS_02_1.VOB': 20 })).toEqual([]);
	});
});

describe('isMainVideoBesideDisc', () => {
	const DVD: Disc = { files: new Set(), mainSize: 4000 * MB, complete: true };
	const isMain = (name: string, sizeMb: number, context = MOVIE) =>
		isMainVideoBesideDisc({ relativePath: name, size: sizeMb * MB }, DVD, context);

	it.each([
		['a small conversion with the title', 'Example.Movie.2024.x265.mkv', 480],
		['the title without a year', 'example movie.mkv', 200],
		['any name at half the size of the film', 'a1b2c3.mkv', 2000]
	])('is true for %s', (_name, file, sizeMb) => {
		expect(isMain(file, sizeMb)).toBe(true);
	});

	it.each([
		['a making-of', 'Making.of.mkv', 600],
		['a making-of with the title', 'Example.Movie.2024.Making.Of.mkv', 600],
		['another title', 'Example.Movie.The.Story.mkv', 600],
		['a clip with the title', 'Example.Movie.2024.mkv', 199],
		['any name below half the size of the film', 'a1b2c3.mkv', 1999]
	])('is false for %s', (_name, file, sizeMb) => {
		expect(isMain(file, sizeMb)).toBe(false);
	});

	it('accepts a named episode of any size for a series only', () => {
		for (const file of ['Show.S01E03.mkv', '1x03.mkv', 'E01.mkv', 'Season 1/Episode 2.mkv']) {
			expect(isMain(file, 60, EPISODE)).toBe(true);
		}
		expect(isMain('clip.mkv', 60, EPISODE)).toBe(false);
		expect(isMain('E01.mkv', 60)).toBe(false);
	});
});

describe('isDiscStructure', () => {
	const DVD = [video('VIDEO_TS/VTS_01_1.VOB', 1024), video('VIDEO_TS/VTS_01_2.VOB', 1024)];

	it.each([
		['a DVD', DVD],
		['a DVD with its index files', [...DVD, other('VIDEO_TS/VTS_01_0.IFO', 0.1)]],
		['a DVD with a sample', [...DVD, video('sample.mkv', 20)]],
		['a DVD with scans', [...DVD, other('Scans/cover.jpg', 20), other('Scans/back.tif', 40)]],
		['a DVD with subtitles', [...DVD, other('Subs/movie.sub', 15), other('Subs/movie.idx', 1)]],
		['a DVD with parity data', [...DVD, other('movie.vol000+01.par2', 300)]],
		['a DVD with packed subtitles', [...DVD, other('Subs/subs.rar', 12)]],
		['a DVD with a making-of', [...DVD, video('Making.of.mkv', 600)]],
		['a DVD with a large extra', [...DVD, video('Extras/big.mkv', 1500)]],
		['an image with a trailer', [other('movie.iso', 4000), video('movie-trailer.mkv', 150)]],
		['an ISO image', [other('movie.ISO', 4000), other('movie.nfo', 0)]],
		['an IMG image', [other('movie.img', 4000)]]
	])('is true for %s', (_name, files) => {
		expect(isDiscStructure(files, MOVIE)).toBe(true);
	});

	it.each([
		['nothing', []],
		['a small image', [other('driver.iso', 20)]],
		['a disc image next to unknown data', [other('movie.iso', 4000), other('a.bin', 700)]],
		['a DVD next to unknown data', [...DVD, other('a.bin', 700)]],
		[
			'archives and a DVD with a gap',
			[DVD[0], video('VIDEO_TS/VTS_01_3.VOB', 9), other('a.rar', 50)]
		],
		['a DVD next to its conversion', [...DVD, video('Example.Movie.2024.mkv', 480)]],
		[
			'a film with a DVD in its extras',
			[
				video('film.mkv', 450),
				video('Extras/VTS_01_1.VOB', 1024),
				video('Extras/VTS_01_2.VOB', 1024)
			]
		],
		['a .strm stub next to a DVD', [...DVD, video('movie.strm', 0)]],
		['a DVD next to a large video', [...DVD, video('The.Bonus.mkv', 4000)]],
		['a Blu-ray folder', [video('BDMV/STREAM/00800.m2ts', 20000), other('BDMV/index.bdmv', 0)]],
		['a DVD without its videos', [other('VIDEO_TS/VTS_01_0.IFO', 0.1)]]
	])('is false for %s', (_name, files) => {
		expect(isDiscStructure(files, MOVIE)).toBe(false);
	});
});

describe('isDownloadAllThere', () => {
	it('needs at least half of the size the client reports', () => {
		expect(isDownloadAllThere([video('a.mkv', 60)], 70 * MB)).toBe(true);
		expect(isDownloadAllThere([video('sample.mkv', 60)], 4000 * MB)).toBe(false);
	});

	it.each([null, undefined, 0])('proves nothing without a known size (%s)', (size) => {
		expect(isDownloadAllThere([video('a.mkv', 60)], size)).toBe(false);
	});
});

describe('hasOnlyOtherEpisodes', () => {
	const judge = (release: string, ...names: string[]) =>
		hasOnlyOtherEpisodes(
			names.map((name) => video(name, 500)),
			release
		);

	it.each([
		[
			'one episode, the file is another',
			'Example.Show.S01E02.1080p-GRP',
			['Example.Show.S01E03.mkv']
		],
		['one episode, the file is of another season', 'Example.Show.S01E02-GRP', ['a.2x02.mkv']],
		['a season with a year', 'Example Show S01 (2019) [1080p]', ['a.S02E01.mkv']],
		['a title with an audio token', 'Example.Show.S01.1080p.DD5.1x264-GRP', ['a.S02E01.mkv']],
		[
			'a pack, every file from another season',
			'Example.Show.S01.1080p-GRP',
			['a.S02E01.mkv', 'a.2x02.mkv']
		],
		['a range of seasons', 'Example.Show.S01-S03.1080p-GRP', ['a.S04E01.mkv']],
		['a range of episodes', 'Example.Show.S01E01-E03.1080p-GRP', ['a.S01E04E05.mkv']]
	])('is true for %s', (_name, release, files) => {
		expect(judge(release, ...files)).toBe(true);
	});

	it.each([
		['numbers that agree', 'Example.Show.S01E02.1080p-GRP', ['Example.Show.S01E02.mkv']],
		['one file that agrees', 'Example.Show.S01.1080p-GRP', ['a.S02E01.mkv', 'a.S01E01.mkv']],
		['one file without numbers', 'Example.Show.S01.1080p-GRP', ['a.S02E01.mkv', 'bonus.mkv']],
		['an obfuscated name', 'Example.Show.S01E02.1080p-GRP', ['a1b2c3d4e5.mkv']],
		['only an episode title', 'Example.Show.S01E02.1080p-GRP', ['The North Remembers.mkv']],
		['absolute numbering', 'Example.Show.S01E02.1080p-GRP', ['Example Show - 14.mkv']],
		['three digits', 'Example.Show.S01E02.1080p-GRP', ['example.show.203.mkv']],
		['an air date', 'Example.Show.S01E02.1080p-GRP', ['Example.Show.2024.03.05.mkv']],
		['a special', 'Example.Show.S01E02.1080p-GRP', ['Example.Show.S00E03.mkv']],
		['an OVA', 'Example.Show.S01E02.1080p-GRP', ['Example.Show.OVA3.mkv']],
		['a half episode', 'Example.Show.S01E02.1080p-GRP', ['Example.Show.S01E05.5.mkv']],
		['a revision', 'Example.Show.S01E02.1080p-GRP', ['Example.Show.S01E05v2.mkv']],
		['two markers', 'Example.Show.S01E02.1080p-GRP', ['Example.Show.S01E01-S01E03.mkv']],
		['a range that covers it', 'Example.Show.S01E02.1080p-GRP', ['Example.Show.S01E01-E03.mkv']],
		['an x range that covers it', 'Example.Show.S01E02.1080p-GRP', ['Example.Show.1x01-03.mkv']],
		['an x with the S kept', 'Example.Show.S01E02.1080p-GRP', ['S01x003 (E003).mkv']],
		['an x with the S kept in the title', 'Example.Show.S01x02.1080p-GRP', ['a.S02E02.mkv']],
		['a frame size', 'Example.Show.S01E02.1080p-GRP', ['example.1920x1080.mkv']],
		['a season between the ends', 'Example.Show.S01-S03.1080p-GRP', ['a.S02E01.mkv']],
		['a season range in short', 'Example.Show.S01-03.1080p-GRP', ['a.S02E01.mkv']],
		['a release without numbers', 'Example.Show.Complete.1080p-GRP', ['a.S02E01.mkv']],
		['a season in words', 'Example.Show.Season.1.1080p-GRP', ['a.S02E01.mkv']],
		['1x02 in the title', 'Example.Show.1x02.720p-GRP', ['a.S02E02.mkv']],
		['a word like 3x33 in the title', 'The.3x33.Show.1080p-GRP', ['a.S01E01.mkv']],
		['3x33 next to a season', 'The.3x33.Show.S01.1080p-GRP', ['a.S01E01.mkv']],
		['a model name in the title', 'Galaxy.S8.Story.1080p-GRP', ['a.S01E01.mkv']],
		['a longer model name', 'Galaxy.S10.Story.1080p-GRP', ['a.S01E01.mkv']],
		['a season at the end of the title', 'Example Show S01', ['a.S02E01.mkv']],
		['a part of a season', 'Example.Show.S02.Part.2.1080p-GRP', ['a.S01E13.mkv']],
		['a relay in the file name', 'Example.Show.S01E02.1080p-GRP', ['The.4x100.Relay.mkv']],
		['a codec in the file name', 'Example.Show.S01E02.1080p-GRP', ['show.DD5.1x264.mkv']],
		['a pack of specials', 'Example.Show.S00.1080p-GRP', ['a.S02E01.mkv']],
		['no video', 'Example.Show.S01.1080p-GRP', []]
	])('is false for %s', (_name, release, files) => {
		expect(judge(release, ...files)).toBe(false);
	});

	it.each([
		'DD5.1x264',
		'DDP5.1x265',
		'DD5 1x264',
		'AAC2.0x264',
		'DD5.1.x264',
		'TrueHD.7.1x265',
		'5.1.h264',
		'1920x1080'
	])('does not read an episode out of %s', (token) => {
		expect(judge(`Example.Show.S02.1080p.WEB-DL.${token}-GRP`, 'Example.Show.S02E01.mkv')).toBe(
			false
		);
		expect(judge(`Example.Show.${token}-GRP`, 'Example.Show.S02E01.mkv')).toBe(false);
		expect(judge(`Example.Show.S02E01.${token}-GRP`, 'Example.Show.S02E01.mkv')).toBe(false);
		expect(judge('Example.Show.S02E01.1080p-GRP', `Example.Show.S02E01.${token}.mkv`)).toBe(false);
	});

	it('is not confused by digits that follow the episode', () => {
		expect(judge('Example.Show.S01E02.1080p-GRP', 'Example.Show.S01E02-1080p.mkv')).toBe(false);
		expect(judge('Example.Show.S01E06-720p-GRP', 'Example.Show.S01E05-720p.mkv')).toBe(true);
	});

	// Names that say nothing about which show it is: episode titles, short forms,
	// random tokens, translations, another transliteration. With numbers that
	// agree with the release none of them may matter.
	it.each([
		['Game.of.Thrones.S02.1080p-GRP', 'S02E01 - The North Remembers.mkv'],
		['Game.of.Thrones.S02.1080p-GRP', '2x01 - The North Remembers.mkv'],
		['Game.of.Thrones.S01E04.1080p-GRP', 'S01E04.Cripples.Bastards.1080p.mkv'],
		['The.Big.Bang.Theory.S02.720p-GRP', 'tbbt.s02e01.720p.mkv'],
		['The.Big.Bang.Theory.S02.720p-GRP', 'grp-tbbt-s02e01.mkv'],
		['The.Big.Bang.Theory.S02.720p-GRP', 'x7f9a-s02e01.mkv'],
		['Haus.des.Geldes.S02.German.1080p-GRP', 'Money.Heist.S02E01.mkv'],
		['The.Bridge.S02.1080p-GRP', 'die.bruecke.s02e01.mkv'],
		['Rocky.Show.II.S02.1080p-GRP', 'Rocky.Show.2.S02E01.mkv'],
		['Example.Show.S05E03.1080p-GRP', 'Other.Series.S05E03.mkv']
	])('does not look at the title: %s with %s', (release, file) => {
		expect(judge(release, file)).toBe(false);
	});
});

describe('listDownloadedFiles', () => {
	let dir: string;

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), 'cinephage-release-fault-'));
	});

	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	async function addFile(relativePath: string, content: string | Buffer, size?: number) {
		const path = join(dir, relativePath);
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, content);
		if (size !== undefined) await truncate(path, size);
		return path;
	}

	it('lists nested files and recognises a video without an extension', async () => {
		await addFile('info.nfo', 'nfo');
		await addFile('Sample/clip.mkv', 'x', 2 * MB);
		await addFile('a1b2c3', Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), 3 * MB);

		const files = await listDownloadedFiles(dir);

		expect(files).toHaveLength(3);
		expect(files).toEqual(
			expect.arrayContaining([
				{ relativePath: 'info.nfo', size: 3, isVideo: false },
				{ relativePath: join('Sample', 'clip.mkv'), size: 2 * MB, isVideo: true },
				{ relativePath: 'a1b2c3', size: 3 * MB, isVideo: true }
			])
		);
	});

	it('marks a video that is called something else', async () => {
		await addFile('movie.txt', Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), 3 * MB);
		await addFile('readme.txt', 'text');

		const files = await listDownloadedFiles(dir);

		expect(files?.find((file) => file.relativePath === 'movie.txt')?.contradictsName).toBe(true);
		expect(files?.find((file) => file.relativePath === 'readme.txt')).not.toHaveProperty(
			'contradictsName'
		);
	});

	// Root may read everything, whatever the mode says.
	// Root reads everything, and Windows has no mode that forbids reading.
	it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
		'marks a file that cannot be read',
		async () => {
			await chmod(await addFile('setup.exe', 'x', 3 * MB), 0o000);
			expect(await listDownloadedFiles(dir)).toEqual([
				{ relativePath: 'setup.exe', size: 3 * MB, isVideo: false, contradictsName: true }
			]);
		}
	);

	it('accepts a download that is a single file', async () => {
		const path = await addFile('movie.mkv', 'x', MB);
		expect(await listDownloadedFiles(path)).toEqual([
			{ relativePath: 'movie.mkv', size: MB, isVideo: true }
		]);
	});

	it('returns null for a path that does not exist', async () => {
		expect(await listDownloadedFiles(join(dir, 'missing'))).toBeNull();
	});

	it('returns null when a part of the download cannot be read', async () => {
		await addFile('info.nfo', 'nfo');
		await symlink(join(dir, 'gone.mkv'), join(dir, 'movie.mkv'));
		expect(await listDownloadedFiles(dir)).toBeNull();
	});
});
