import { describe, it, expect } from 'vitest';
import {
	DEFAULT_MUSIC_PROFILE,
	gradeMusicRelease,
	parseMusicRelease,
	type MusicQualityProfile
} from './parse-release.js';

/** Titles taken from a live search, not invented. */
describe('parseMusicRelease', () => {
	it('reads a plain FLAC album name', () => {
		const parsed = parseMusicRelease('Daft Punk Discovery 2001 FLAC 88');

		expect(parsed).toMatchObject({ format: 'flac', lossless: true, year: 2001 });
		expect(parsed.bitrateKbps).toBeNull();
	});

	it('reads bit depth and sample rate from the 24-96 shorthand', () => {
		const parsed = parseMusicRelease('Daft Punk - Discovery (2001) [24-96 Hi Res] [FLAC]');

		expect(parsed).toMatchObject({ format: 'flac', bitDepth: 24, sampleRateKhz: 96, year: 2001 });
	});

	it('reads a bitrate written with an underscore or dash separator', () => {
		// Live title from TheRARBG: "… Asylum  Rap  Hip-Hop  (2026) 320_kbps Beats".
		const parsed = parseMusicRelease(
			'Inpatient (Chris Webby) - Asylum Rap Hip-Hop (2026) 320_kbps Beats'
		);

		expect(parsed.bitrateKbps).toBe(320);
	});

	it('says the codec is missing when only a bitrate is stated', () => {
		const grade = gradeMusicRelease(DEFAULT_MUSIC_PROFILE, {
			title: 'Inpatient - Asylum Rap Hip-Hop (2026) 320_kbps Beats'
		});

		expect(grade.accepted).toBe(false);
		expect(grade.reasons[0]).toBe(
			'the name states 320 kbps but no codec, so no quality tier can grade it'
		);
	});

	it('reads a lossy bitrate without mistaking a year for one', () => {
		const parsed = parseMusicRelease('Daft Punk Discography 1997 2013 Mp3 320 88');

		expect(parsed).toMatchObject({ format: 'mp3', lossless: false, bitrateKbps: 320, year: 1997 });
	});

	it('recognises a vinyl rip by its usual markers', () => {
		const parsed = parseMusicRelease('Daft Punk - Homework (1997) (PBTHAL LP 24-96) FLAC 88');

		expect(parsed).toMatchObject({ source: 'vinyl', bitDepth: 24, sampleRateKhz: 96 });
	});

	it.each(['16BIT', '24BIT'])('reads a format glued to the source tag (%s-WEBFLAC)', (depth) => {
		const parsed = parseMusicRelease(`Some_Artist-Some_Album-${depth}-WEBFLAC-2022-GRP`);

		expect(parsed).toMatchObject({
			format: 'flac',
			lossless: true,
			source: 'web',
			bitDepth: Number.parseInt(depth, 10)
		});
	});

	it('does not read a format out of a group name that ends in it', () => {
		expect(parseMusicRelease('Some_Artist-Some_Album-2022-SomeGrpFlac').format).toBe('unknown');
	});

	it('recognises a web source and an unknown format', () => {
		expect(parseMusicRelease('Some Album 2020 WEB FLAC').source).toBe('web');
		const unknown = parseMusicRelease('Some Album 2020');
		expect(unknown.format).toBe('unknown');
		expect(unknown.lossless).toBe(false);
	});
});

describe('gradeMusicRelease - tiers, not seeders', () => {
	it('puts hi-res lossless on the top rung and 16-bit lossless one below', () => {
		const hires = gradeMusicRelease(DEFAULT_MUSIC_PROFILE, {
			title: 'Album (2021) [24-96] [FLAC]'
		});
		const cd = gradeMusicRelease(DEFAULT_MUSIC_PROFILE, { title: 'Album (2021) [FLAC]' });

		expect(hires.tierIndex).toBe(0);
		expect(cd.tierIndex).toBe(1);
		expect(hires.tierIndex).toBeLessThan(cd.tierIndex);
	});

	it('falls back to lossy only when the profile allows it', () => {
		const strict: MusicQualityProfile = { ...DEFAULT_MUSIC_PROFILE, allowFallback: false };

		const loose = gradeMusicRelease(DEFAULT_MUSIC_PROFILE, { title: 'Album 2020 MP3 320' });
		expect(loose.tierIndex).toBe(2);
		expect(loose.accepted).toBe(true);

		const strictGrade = gradeMusicRelease(strict, { title: 'Album 2020 MP3 320' });
		expect(strictGrade.accepted).toBe(false);
		expect(strictGrade.reasons.join(' ')).toMatch(/fallback is off/);
	});

	it('rejects a release no tier matches, and a size outside the bounds', () => {
		const profile: MusicQualityProfile = {
			...DEFAULT_MUSIC_PROFILE,
			minSizeMb: 50,
			maxSizeMb: 5000
		};

		expect(gradeMusicRelease(profile, { title: 'Album 2020' }).accepted).toBe(false);
		expect(
			gradeMusicRelease(profile, { title: 'Album 2020 FLAC', size: 10 * 1024 * 1024 }).accepted
		).toBe(false);
		expect(
			gradeMusicRelease(profile, { title: 'Album 2020 FLAC', size: 400 * 1024 * 1024 }).accepted
		).toBe(true);
	});

	it('uses the source only to break ties inside a rung', () => {
		const vinyl = gradeMusicRelease(DEFAULT_MUSIC_PROFILE, {
			title: 'Album (2021) (PBTHAL LP) FLAC'
		});
		const web = gradeMusicRelease(DEFAULT_MUSIC_PROFILE, { title: 'Album (2021) WEB FLAC' });

		expect(vinyl.tierIndex).toBe(web.tierIndex);
		expect(vinyl.score).toBeGreaterThan(web.score);
	});

	it('accepts a streaming release without inventing a codec', () => {
		const grade = gradeMusicRelease(DEFAULT_MUSIC_PROFILE, {
			title: 'Daft Punk - Discovery (2001) [Streaming]',
			protocol: 'streaming'
		});

		expect(grade.accepted).toBe(true);
		expect(grade.tierLabel).toBe('Streaming');
		expect(grade.score).toBeLessThan(
			gradeMusicRelease(DEFAULT_MUSIC_PROFILE, { title: 'Album FLAC' }).score
		);
	});

	it('still rejects an unparseable name when the protocol is not streaming', () => {
		const grade = gradeMusicRelease(DEFAULT_MUSIC_PROFILE, {
			title: 'Daft Punk - Discovery (2001) [Streaming]'
		});

		expect(grade.accepted).toBe(false);
	});
});

describe('gradeMusicRelease - streaming is a tier, not a free pass', () => {
	const base = {
		id: 'p',
		name: 'Test',
		allowFallback: true,
		formatScores: {}
	};

	it('accepts streaming when the ladder has a streaming rung', () => {
		const grade = gradeMusicRelease(
			{
				...base,
				tiers: [
					{ kind: 'lossless', label: 'Lossless' },
					{ kind: 'streaming', label: 'Streaming' }
				]
			},
			{ title: 'Album [Streaming]', protocol: 'streaming' }
		);
		expect(grade.accepted).toBe(true);
		expect(grade.tierIndex).toBe(1);
	});

	it('refuses streaming when the ladder has none', () => {
		const grade = gradeMusicRelease(
			{ ...base, tiers: [{ kind: 'lossless', label: 'FLAC', formats: ['flac'] }] },
			{ title: 'Album [Streaming]', protocol: 'streaming' }
		);
		expect(grade.accepted).toBe(false);
		expect(grade.reasons[0]).toMatch(/does not allow streaming/i);
	});

	it('never matches a torrent against the streaming rung', () => {
		const grade = gradeMusicRelease(
			{ ...base, tiers: [{ kind: 'streaming', label: 'Streaming' }] },
			{ title: 'Daft Punk Discovery 2001 FLAC', protocol: 'torrent' }
		);
		expect(grade.accepted).toBe(false);
	});
});

describe('gradeMusicRelease - the indexer category, when the name states no format', () => {
	const title = 'Some_Artist-Some_Album-WEB-2023-GRP';
	const grade = (categories: number[], name = title, profile = DEFAULT_MUSIC_PROFILE) =>
		gradeMusicRelease(profile, { title: name, categories });
	const only = (tier: MusicQualityProfile['tiers'][number]): MusicQualityProfile => ({
		...DEFAULT_MUSIC_PROFILE,
		tiers: [tier]
	});

	it.each([[[3040]], [[3000, 3040, 103000, 103040]]])(
		'grades %j as lossless of unknown codec and bit depth',
		(categories) => {
			const result = grade(categories);

			expect(result).toMatchObject({ accepted: true, tierLabel: 'Lossless' });
			// Still what the name says: the list must not show a codec nobody stated.
			expect(result.parsed).toMatchObject({ format: 'unknown', bitDepth: null });
		}
	);

	it.each([[[3010]], [[3000, 3010, 103000, 103010]]])(
		'grades %j as MP3 of unknown bitrate',
		(categories) => {
			const result = grade(categories);

			expect(result).toMatchObject({ accepted: true, tierLabel: 'Lossy' });
			expect(result.parsed).toMatchObject({ format: 'unknown', bitrateKbps: null });
		}
	);

	it.each([[[]], [[3000]], [[3000, 103000]], [[3020]], [[3030]], [[3050]], [[103010]], [[103040]]])(
		'takes %j as no evidence',
		(categories) => {
			expect(grade(categories)).toMatchObject({ accepted: false, tierIndex: -1 });
		}
	);

	it('takes a release filed as both MP3 and lossless as no evidence', () => {
		expect(grade([3010, 3040]).accepted).toBe(false);
	});

	it('never satisfies a format list, a bit depth or a bitrate with a lossless category', () => {
		expect(grade([3040], title, only({ label: 'FLAC', formats: ['flac'] })).accepted).toBe(false);
		expect(
			grade([3040], title, only({ label: 'Hi-res', lossless: true, minBitDepth: 24 })).accepted
		).toBe(false);
	});

	it('never satisfies a minimum bitrate with the MP3 category', () => {
		const profile = only({ label: '256+', formats: ['mp3'], minBitrateKbps: 256 });

		expect(grade([3010], title, profile).accepted).toBe(false);
	});

	it('lets a format in the name win over the category', () => {
		expect(grade([3010], 'Some_Album-FLAC-2023').tierLabel).toBe('Lossless');
		expect(grade([3040], 'Some Album 2023 MP3').tierLabel).toBe('Lossy');
	});

	it.each(['Some Album 2023 320kbps', 'Some Album 2023 V0'])(
		'does not call "%s" lossless because of its category',
		(name) => {
			expect(grade([3040], name).accepted).toBe(false);
		}
	);

	it('keeps a bit depth the name states beside the lossless category', () => {
		expect(grade([3040], 'Some Album 2023 24bit').tierLabel).toBe('Lossless 24-bit');
		expect(grade([3040], 'Some Album 2023 [24-192]').tierLabel).toBe('Lossless 24-bit');
	});

	it('does not call a release MP3 whose name states a bit depth', () => {
		expect(grade([3010], 'Some Album 2023 24bit').accepted).toBe(false);
	});

	it('uses a bitrate the name states beside the MP3 category', () => {
		expect(grade([3010], 'Some Album 2023 320kbps').tierLabel).toBe('High-bitrate lossy');
	});

	it('ranks a release that names its format above one only filed as it', () => {
		expect(grade([3040], 'Some Album 2023 FLAC').score).toBeGreaterThan(
			grade([3040], 'Some Album 2023').score
		);
	});
});

describe('gradeMusicRelease - the category only fills what the name leaves open', () => {
	const base = 'Some Artist - Some Album (2020)';
	const grade = (name: string, categories: number[], profile = DEFAULT_MUSIC_PROFILE) =>
		gradeMusicRelease(profile, { title: name, categories });
	/** The result the name alone gives. */
	const unchanged = (name: string, categories: number[]) =>
		expect(grade(name, categories)).toEqual(
			gradeMusicRelease(DEFAULT_MUSIC_PROFILE, { title: name })
		);

	it.each([
		...['VBR', 'CBR', 'V1', 'VBR 245kbps', '320k', '[320K]', '245kbps', '96kbps', '64 kbps'],
		...['320MP3', 'WEBMP3', 'CDMP3', '_MP3_', 'AAC256', 'WMA', 'AC3', 'EAC3 Atmos', 'DTS'],
		...['Vorbis', 'lossy', '24bit 320kbps']
	])('does not call a release marked "%s" lossless', (mark) => {
		unchanged(`${base} ${mark}`, [3000, 3040]);
	});

	it.each([
		...['APE', 'WV', 'WavPack', 'AIFF', 'DSD64', 'SACD', 'Lossless', 'Hi-Res', 'HiRes', 'MQA'],
		...['96kHz', '44.1 KHZ', '24bits', '_24bit_', '24_96', 'CDFLAC', 'WMA', 'AC3', 'DTS', 'AAC256']
	])('does not call a release marked "%s" MP3', (mark) => {
		unchanged(`${base} ${mark}`, [3000, 3010]);
	});

	it.each(['The Example Shires - Some Album (2020)', 'Flaco Example - Some Album (2020)'])(
		'does not find a lossless mark inside a word of "%s"',
		(name) => {
			expect(grade(name, [3010]).tierLabel).toBe('Lossy');
		}
	);

	it.each([
		`Some Artist - 24K Example (2020)`,
		`Some Composer - Symphony No 40 K 550`,
		`Some Artist - Example K-Pop Hits 2020 K-Pop`,
		`Some_Artist-Some_Album-2020-K2`
	])('does not take the K in "%s" for a bitrate', (name) => {
		expect(grade(name, [3040]).tierLabel).toBe('Lossless');
	});

	it.each(['320kbs', '320kbit', '320kb', '320kb/s'])(
		'does not call a release marked "%s" lossless',
		(mark) => {
			unchanged(`${base} ${mark}`, [3040]);
		}
	);

	it.each(['Some Artist - Route 256 (2020)', 'Some Artist-Some Album-(CAT-320)-WEB-2020-GRP'])(
		'does not take the number in "%s" for a bitrate',
		(name) => {
			const result = grade(name, [3010]);

			expect(result.tierLabel).toBe('Lossy');
			expect(result.parsed.bitrateKbps).toBeNull();
		}
	);

	it.each([[[3020, 3010]], [[3030, 3010]], [[3000, 3020, 3040]], [[3000, 3030, 3040]]])(
		'takes %j as no evidence, being video or audiobook too',
		(categories) => {
			unchanged(base, categories);
		}
	);

	it.each([`${base} 24-192`, `${base} 24bit 192 kHz`])(
		'shows no bitrate for "%s" filed as lossless',
		(name) => {
			const result = grade(name, [3040]);

			expect(result.tierLabel).toBe('Lossless 24-bit');
			expect(result.parsed.bitrateKbps).toBeNull();
		}
	);

	// "Add tier" in the profile editor creates a lossy rung without formats.
	const anyLossy: MusicQualityProfile = {
		...DEFAULT_MUSIC_PROFILE,
		tiers: [
			{ label: 'FLAC', formats: ['flac'] },
			{ label: 'Any lossy', lossless: false }
		]
	};

	it.each([base, `${base} 24bit`])(
		'keeps accepting "%s" when no rung takes it as lossless',
		(name) => {
			expect(grade(name, [3040], anyLossy)).toMatchObject({
				accepted: true,
				tierLabel: 'Any lossy'
			});
		}
	);

	it('does not move a release to a lower rung because of its category', () => {
		const lossyFirst: MusicQualityProfile = {
			...anyLossy,
			allowFallback: false,
			tiers: [
				{ label: 'Any lossy', lossless: false },
				{ label: 'Lossless', lossless: true }
			]
		};

		expect(grade(base, [3040], lossyFirst)).toMatchObject({
			accepted: true,
			tierLabel: 'Any lossy'
		});
	});

	it('leaves a streaming release on the streaming rung', () => {
		const result = gradeMusicRelease(DEFAULT_MUSIC_PROFILE, {
			title: base,
			protocol: 'streaming',
			categories: [3040]
		});

		expect(result.tierLabel).toBe('Streaming');
	});
});
