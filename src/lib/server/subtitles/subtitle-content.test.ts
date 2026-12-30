import { describe, expect, it } from 'vitest';
import {
	detectSubtitleFormatFromContent,
	isSubtitleExtension,
	isZipContent,
	parseEpisodeMarkers,
	parsePackEpisodeNumbers,
	selectSubtitleZipEntry,
	type ZipEntryLike
} from './subtitle-content.js';

function entry(name: string, content: string): ZipEntryLike {
	return {
		entryName: name,
		isDirectory: false,
		getData: () => Buffer.from(content, 'utf-8')
	};
}

describe('detectSubtitleFormatFromContent', () => {
	it('detects SRT from timestamps', () => {
		expect(
			detectSubtitleFormatFromContent(
				Buffer.from('1\n00:00:01,000 --> 00:00:02,000\nHello\n', 'utf-8')
			)
		).toBe('srt');
	});

	it('detects SRT with a UTF-8 BOM', () => {
		const content = Buffer.concat([
			Buffer.from([0xef, 0xbb, 0xbf]),
			Buffer.from('1\n00:00:01,000 --> 00:00:02,000\nHello\n', 'utf-8')
		]);
		expect(detectSubtitleFormatFromContent(content)).toBe('srt');
	});

	it('detects VTT from the WEBVTT header', () => {
		expect(
			detectSubtitleFormatFromContent(
				Buffer.from('WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHello\n', 'utf-8')
			)
		).toBe('vtt');
	});

	it('treats header-less dot-separated timing as SRT (SRT accepts both separators)', () => {
		expect(
			detectSubtitleFormatFromContent(
				Buffer.from('00:00:01.000 --> 00:00:02.000\nHello\n', 'utf-8')
			)
		).toBe('srt');
	});

	it('detects ASS and SSA from the version tag', () => {
		expect(
			detectSubtitleFormatFromContent(
				Buffer.from('[Script Info]\nScriptType: v4.00+\n[Events]\n', 'utf-8')
			)
		).toBe('ass');
		expect(
			detectSubtitleFormatFromContent(
				Buffer.from('[Script Info]\nScriptType: v4.00\n[Events]\n', 'utf-8')
			)
		).toBe('ssa');
	});

	it('detects MicroDVD .sub from cue indices', () => {
		expect(detectSubtitleFormatFromContent(Buffer.from('{1}{1}23.976\nHello\n', 'utf-8'))).toBe(
			'sub'
		);
	});

	it('returns unknown for arbitrary text and binary payloads', () => {
		expect(detectSubtitleFormatFromContent(Buffer.from('just some random text', 'utf-8'))).toBe(
			'unknown'
		);
		expect(detectSubtitleFormatFromContent(Buffer.from([0x00, 0x01, 0x02, 0x03]))).toBe('unknown');
	});

	it('does not treat a zip header as a subtitle format', () => {
		expect(detectSubtitleFormatFromContent(Buffer.from('PK\x03\x04', 'binary'))).toBe('unknown');
	});

	it('recognizes zip magic bytes', () => {
		expect(isZipContent(Buffer.from('PK\x03\x04', 'binary'))).toBe(true);
		expect(isZipContent(Buffer.from('not a zip'))).toBe(false);
	});

	it('recognizes subtitle extensions case-insensitively', () => {
		expect(isSubtitleExtension('.SRT')).toBe(true);
		expect(isSubtitleExtension('ass')).toBe(true);
		expect(isSubtitleExtension('.mkv')).toBe(false);
	});
});

describe('selectSubtitleZipEntry', () => {
	it('uses the sole subtitle entry', () => {
		const result = selectSubtitleZipEntry([entry('Movie.srt', 'x')], { language: 'en' });
		expect(result.entry.entryName).toBe('Movie.srt');
		expect(result.ambiguous).toBe(false);
	});

	it('ignores directory entries and non-subtitle files', () => {
		const result = selectSubtitleZipEntry(
			[
				{ entryName: 'subs/', isDirectory: true, getData: () => Buffer.from('') },
				entry('readme.txt', 'x'),
				entry('Movie.en.srt', 'x')
			],
			{ language: 'en' }
		);
		expect(result.entry.entryName).toBe('Movie.en.srt');
	});

	it('throws when no subtitle entry exists', () => {
		expect(() => selectSubtitleZipEntry([entry('readme.txt', 'x')], { language: 'en' })).toThrow(
			'No subtitle file found in zip archive'
		);
	});

	it('prefers the exact language tag over other languages', () => {
		const result = selectSubtitleZipEntry(
			[entry('Movie.fr.srt', 'x'), entry('Movie.en.srt', 'x')],
			{ language: 'en' }
		);
		expect(result.entry.entryName).toBe('Movie.en.srt');
		expect(result.ambiguous).toBe(false);
	});

	it('accepts alpha-3 and region language variants', () => {
		const result = selectSubtitleZipEntry(
			[entry('Movie.eng.srt', 'x'), entry('Movie.pt-BR.srt', 'x')],
			{ language: 'en-US' }
		);
		expect(result.entry.entryName).toBe('Movie.eng.srt');
	});

	it('prefers the episode/release stem when languages tie', () => {
		const result = selectSubtitleZipEntry(
			[entry('Other.Release.en.srt', 'x'), entry('Show.S01E02.1080p.en.srt', 'x')],
			{ language: 'en', videoFileName: 'Show.S01E02.1080p.WEB.mkv' }
		);
		expect(result.entry.entryName).toBe('Show.S01E02.1080p.en.srt');
	});

	it('prefers forced/HI tagged entries when requested', () => {
		const result = selectSubtitleZipEntry(
			[entry('Movie.en.srt', 'x'), entry('Movie.en.forced.srt', 'x')],
			{ language: 'en', isForced: true }
		);
		expect(result.entry.entryName).toBe('Movie.en.forced.srt');

		const hi = selectSubtitleZipEntry(
			[entry('Movie.en.srt', 'x'), entry('Movie.en.sdh.srt', 'x')],
			{ language: 'en', isHearingImpaired: true }
		);
		expect(hi.entry.entryName).toBe('Movie.en.sdh.srt');
	});

	it('breaks ambiguous ties deterministically by entry name and reports ambiguity', () => {
		const result = selectSubtitleZipEntry(
			[entry('Movie.eng.srt', 'x'), entry('Movie.en.srt', 'x')],
			{ language: 'en' }
		);
		expect(result.ambiguous).toBe(true);
		// localeCompare: 'Movie.en.srt' < 'Movie.eng.srt'
		expect(result.entry.entryName).toBe('Movie.en.srt');
		expect(result.candidates).toEqual(['Movie.en.srt', 'Movie.eng.srt']);
	});

	it('never falls back to first-by-extension when nothing matches', () => {
		// Both entries are non-matching languages; the deterministic pick is the
		// alphabetically first candidate and the ambiguity is reported.
		const result = selectSubtitleZipEntry(
			[entry('Movie.zz.srt', 'x'), entry('Movie.aa.srt', 'x')],
			{ language: 'en' }
		);
		expect(result.ambiguous).toBe(true);
		expect(result.entry.entryName).toBe('Movie.aa.srt');
	});

	describe('season packs', () => {
		// The SubDL archive that handed 05x01 to every Dexter S05 episode.
		const dexterPack = [
			'Dexter S05 720p HDTV x264-Scene_English/Dexter - 05x01 - My Bad.srt',
			'Dexter S05 720p HDTV x264-Scene_English/Dexter S05E07 PROPER 720p HDTV x264-CTU.srt',
			'Dexter S05 720p HDTV x264-Scene_English/dexter.s05e02.720p.hdtv.x264-immerse.srt',
			'Dexter S05 720p HDTV x264-Scene_English/dexter.s05e08.720p.hdtv.x264-ctu.eng.srt',
			'Dexter S05 720p HDTV x264-Scene_English/dexter.s05e09.repack.720p.hdtv.x264-ctu.srt',
			'Dexter S05 720p HDTV x264-Scene_English/dexter.s05e10.720p.hdtv.x264-immerse.srt'
		].map((name) => entry(name, 'x'));

		it('picks the entry of the target episode from explicit season/episode', () => {
			const result = selectSubtitleZipEntry(dexterPack, {
				language: 'en',
				videoFileName:
					"Dexter (2006) - S05E09 - Crise d'ado [Bluray-1080p][TrueHD 5.1][x265]-T4KT.mkv",
				season: 5,
				episodes: [9]
			});
			expect(result.entry.entryName).toContain('s05e09');
			expect(result.ambiguous).toBe(false);
			expect(result.candidates).toHaveLength(dexterPack.length);
		});

		it('falls back to the video file marker when season/episode are not given', () => {
			const result = selectSubtitleZipEntry(dexterPack, {
				language: 'en',
				videoFileName: 'Dexter (2006) - S05E08 - Tic tac, tic tac [Bluray-1080p].mkv'
			});
			expect(result.entry.entryName).toContain('s05e08');
		});

		it('matches NxNN markers', () => {
			const result = selectSubtitleZipEntry(dexterPack, {
				language: 'en',
				season: 5,
				episodes: [1]
			});
			expect(result.entry.entryName).toContain('05x01');
		});

		it('refuses the archive when it has no entry for the target episode', () => {
			expect(() =>
				selectSubtitleZipEntry(dexterPack, { language: 'en', season: 5, episodes: [12] })
			).toThrow('Subtitle zip archive has no entry for S05E12');
			expect(() =>
				selectSubtitleZipEntry(dexterPack, { language: 'en', season: 4, episodes: [9] })
			).toThrow('no entry for S04E09');
		});

		it('matches multi-episode entries and files', () => {
			const pack = [
				entry('Green Lantern - S01E01-E02 - Beware My Power.fr.srt', 'x'),
				entry('Green Lantern - S01E03 - Razers Edge.fr.srt', 'x')
			];
			expect(
				selectSubtitleZipEntry(pack, { language: 'fr', season: 1, episodes: [2] }).entry.entryName
			).toContain('S01E01-E02');
			expect(
				selectSubtitleZipEntry(pack, { language: 'fr', season: 1, episodes: [3] }).entry.entryName
			).toContain('S01E03');
		});

		it('still ranks language among the target episode entries', () => {
			const result = selectSubtitleZipEntry(
				[
					entry('Show.S02E04.fr.srt', 'x'),
					entry('Show.S02E04.en.srt', 'x'),
					entry('Show.S02E05.en.srt', 'x')
				],
				{ language: 'en', season: 2, episodes: [4] }
			);
			expect(result.entry.entryName).toBe('Show.S02E04.en.srt');
			expect(result.ambiguous).toBe(false);
		});

		it('leaves marker-less archives to the ranking', () => {
			const result = selectSubtitleZipEntry(
				[entry('Movie.fr.srt', 'x'), entry('Movie.en.srt', 'x')],
				{ language: 'en', season: 1, episodes: [1] }
			);
			expect(result.entry.entryName).toBe('Movie.en.srt');
		});

		// The SubDL archive that handed S06E01 to every Silicon Valley S06 episode:
		// entries numbered by episode, without any season marker.
		const numberedPack = [
			'01 Artificial Lack of Intelligence.en.srt',
			'02 Blood Money.en.srt',
			'03 Hooli Smokes!.en.srt',
			'07 Exit Event.en.srt'
		].map((name) => entry(name, 'x'));

		it('refuses to guess between episodes named in another script', () => {
			const pack = [entry('Белая Ночь.srt', 'x'), entry('Тихий Берег.srt', 'x')];
			expect(() =>
				selectSubtitleZipEntry(pack, { language: 'ru', season: 1, episodes: [2] })
			).toThrow('does not identify an entry for S01E02');
		});

		it('takes the entry named like the video in another script', () => {
			const pack = [entry('Белая Ночь.srt', 'x'), entry('Тихий Берег.srt', 'x')];
			const result = selectSubtitleZipEntry(pack, {
				language: 'ru',
				videoFileName: 'Тихий Берег.mkv'
			});
			expect(result.entry.entryName).toBe('Тихий Берег.srt');
			expect(result.ambiguous).toBe(false);
		});

		it('reads a leading episode number when entries carry no season marker', () => {
			const result = selectSubtitleZipEntry(numberedPack, {
				language: 'en',
				season: 6,
				episodes: [2]
			});
			expect(result.entry.entryName).toBe('02 Blood Money.en.srt');
			expect(result.ambiguous).toBe(false);
		});

		it('refuses a numbered pack without the target episode', () => {
			expect(() =>
				selectSubtitleZipEntry(numberedPack, { language: 'en', season: 6, episodes: [4] })
			).toThrow('Subtitle zip archive has no entry for S06E04');
		});

		it('reads an episode number that follows a shared title (anime packs)', () => {
			const pack = ['01', '02', '03', '39'].map((n) =>
				entry(`[Hakata Ramen] Jojo5 - ${n}_Track03.ass`, 'x')
			);
			const result = selectSubtitleZipEntry(pack, { language: 'en', season: 5, episodes: [3] });
			expect(result.entry.entryName).toBe('[Hakata Ramen] Jojo5 - 03_Track03.ass');
		});

		it('reads combined season-episode numbers (`Show.402`)', () => {
			const pack = [
				'Dexter.401.BluRay.FR.NOTAG.srt',
				'Dexter.402.BluRay.FR.NOTAG.srt',
				'Dexter.412.FIN.BluRay.FR.NOTAG.srt'
			].map((name) => entry(name, 'x'));
			const result = selectSubtitleZipEntry(pack, { language: 'fr', season: 4, episodes: [2] });
			expect(result.entry.entryName).toBe('Dexter.402.BluRay.FR.NOTAG.srt');
			expect(() =>
				selectSubtitleZipEntry(pack, { language: 'fr', season: 4, episodes: [5] })
			).toThrow('Subtitle zip archive has no entry for S04E05');
		});

		it('keeps the deterministic pick between language variants of one episode', () => {
			const result = selectSubtitleZipEntry(
				[entry('English.srt', 'x'), entry('English (SDH).srt', 'x')],
				{ language: 'en', season: 1, episodes: [3] }
			);
			expect(result.ambiguous).toBe(true);
			expect(['English.srt', 'English (SDH).srt']).toContain(result.entry.entryName);
		});

		it('keeps the deterministic pick between an entry and its HI variant', () => {
			const result = selectSubtitleZipEntry(
				[entry('Show.en.srt', 'x'), entry('Show.HI.en.srt', 'x')],
				{ language: 'en', season: 1, episodes: [3] }
			);
			expect(result.ambiguous).toBe(true);
			expect(['Show.en.srt', 'Show.HI.en.srt']).toContain(result.entry.entryName);
		});

		it('refuses to guess between marker-less entries for a known episode', () => {
			expect(() =>
				selectSubtitleZipEntry(
					[entry('Show Pilot.en.srt', 'x'), entry('Show Finale.en.srt', 'x')],
					{ language: 'en', season: 1, episodes: [3] }
				)
			).toThrow('Subtitle zip archive does not identify an entry for S01E03');
		});

		it('still breaks ties between entries of the target episode', () => {
			const result = selectSubtitleZipEntry(
				[entry('Show.S02E04.en.srt', 'x'), entry('Show.S02E04.eng.srt', 'x')],
				{ language: 'en', season: 2, episodes: [4] }
			);
			expect(result.entry.entryName).toBe('Show.S02E04.en.srt');
			expect(result.ambiguous).toBe(true);
		});
	});
});

describe('parsePackEpisodeNumbers', () => {
	it.each([
		[['01 Artificial Lack of Intelligence.en.srt', '12 - Title.srt'], null, [1, 12]],
		[['Episode 07.srt', 'Episode 08.srt'], null, [7, 8]],
		[['E09.srt', 'E10.srt'], null, [9, 10]],
		[
			['[Hakata Ramen] Jojo5 - 05_Track03.ass', '[Hakata Ramen] Jojo5 - 39_Track03.ass'],
			5,
			[5, 39]
		],
		[
			['[Erai-raws] Show - Part 2 - 10 (22).ass', '[Erai-raws] Show - Part 2 - 11 (23).ass'],
			6,
			[10, 11]
		],
		[['Dexter.401.BluRay.FR.NOTAG.srt', 'Dexter.412.FIN.BluRay.FR.NOTAG.srt'], 4, [1, 12]],
		[['Dexter.410.BluRay.srt', 'Dexter.411.BluRay.srt'], 4, [10, 11]],
		// Hundreds digit is not the target season: absolute numbering, kept as is.
		[['Show - 101.srt', 'Show - 102.srt'], 2, [101, 102]]
	])('reads %j (season %s) as %j', (names, season, expected) => {
		expect(parsePackEpisodeNumbers(names, season)).toEqual(expected);
	});

	it.each([
		[['English.srt', 'English (SDH).srt']],
		[['Movie.720p.srt', 'Movie.480p.srt']],
		[['Show.x264.srt', 'Show.x265.srt']],
		[['Show - 01.en.srt', 'Show - 01.fr.srt']],
		[['Show - 01.srt']]
	])('finds no episode numbers in %j', (names) => {
		expect(parsePackEpisodeNumbers(names, 1).every((n) => n === null)).toBe(true);
	});
});

describe('parseEpisodeMarkers', () => {
	it.each([
		['Show.S05E09.720p.srt', [{ season: 5, episodes: [9] }]],
		['show.s5e9.srt', [{ season: 5, episodes: [9] }]],
		['Show - 05x09 - Title.srt', [{ season: 5, episodes: [9] }]],
		['Show.S01E01-E02.srt', [{ season: 1, episodes: [1, 2] }]],
		['Show.S01E01E02.srt', [{ season: 1, episodes: [1, 2] }]],
		['Show.S01E01-03.srt', [{ season: 1, episodes: [1, 2, 3] }]]
	])('parses %s', (name, expected) => {
		expect(parseEpisodeMarkers(name)).toEqual(expected);
	});

	it.each(['Movie.1080p.x264.srt', 'Movie.1920x1080.srt'])('finds no marker in %s', (name) => {
		expect(parseEpisodeMarkers(name)).toEqual([]);
	});

	it('does not read a resolution after an episode marker as another episode', () => {
		expect(parseEpisodeMarkers('Show.S01E01-1080p.srt')).toEqual([{ season: 1, episodes: [1] }]);
	});
});
