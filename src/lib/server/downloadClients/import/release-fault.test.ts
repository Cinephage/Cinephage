import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmod, mkdir, mkdtemp, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
	findFaultWithoutCandidates,
	hasOnlyJunk,
	hasOnlyOtherEpisodes,
	isDownloadAllThere,
	listDownloadedFiles,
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
	it.skipIf(process.getuid?.() === 0)('marks a file that cannot be read', async () => {
		await chmod(await addFile('setup.exe', 'x', 3 * MB), 0o000);
		expect(await listDownloadedFiles(dir)).toEqual([
			{ relativePath: 'setup.exe', size: 3 * MB, isVideo: false, contradictsName: true }
		]);
	});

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
