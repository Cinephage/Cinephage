import { describe, expect, it, vi } from 'vitest';
import type { ArrDownloadClient, ArrFormatSpecification, ArrProfile } from './ArrClient.js';
import type { CustomFormat, ScoringProfile } from '#lib/server/scoring/types.js';

const active = vi.hoisted(() => ({ formats: [] as unknown[] }));
vi.mock('#lib/server/scoring/formats/registry.js', async () => {
	const { ALL_FORMATS } = await import('#lib/server/scoring/formats/index.js');
	return {
		getActiveFormats: () => [...ALL_FORMATS, ...active.formats],
		invalidateFormatCache: () => {}
	};
});

const { convertFormat } = await import('./formats.js');
const { convertProfile } = await import('./profiles.js');
const { convertClient, needsSecret } = await import('./clients.js');
const { parseRelease, scoreRelease } = await import('#lib/server/scoring/scorer.js');
const { evaluateFormat } = await import('#lib/server/scoring/matcher.js');

const context = { app: 'radarr' as const, languages: new Map([[2, 'fr']]) };

const spec = (
	implementation: string,
	value: unknown,
	flags: { required?: boolean; negate?: boolean } = {}
): ArrFormatSpecification => ({
	name: String(value),
	implementation: `${implementation}Specification`,
	required: false,
	negate: false,
	...flags,
	fields: [{ name: 'value', value }]
});

function matches(specifications: ArrFormatSpecification[], release: string): boolean {
	const result = convertFormat({ id: 1, name: 'x', specifications }, context);
	if ('issue' in result) throw new Error(result.issue);
	const format = { id: 'x', conditions: result.conditions } as CustomFormat;
	return evaluateFormat(format, parseRelease(release)).matches;
}

describe('custom formats', () => {
	it('takes any of the optional conditions of a kind, and all of the kinds', () => {
		const format = [
			spec('ReleaseGroup', '^(FraMeSToR)$'),
			spec('ReleaseGroup', '^(EPSiLON)$'),
			spec('Resolution', 1080)
		];

		expect(matches(format, 'Movie.2020.1080p.BluRay.x264-EPSiLON')).toBe(true);
		expect(matches(format, 'Movie.2020.1080p.BluRay.x264-OTHER')).toBe(false);
		// Alone, a condition nobody marked as required is required all the same.
		expect(matches(format, 'Movie.2020.2160p.BluRay.x265-EPSiLON')).toBe(false);
	});

	it('forgets the optional conditions of a kind that has a required one', () => {
		const format = [
			spec('ReleaseTitle', '\\bIMAX\\b', { required: true }),
			spec('ReleaseTitle', '\\bEnhanced\\b')
		];

		expect(matches(format, 'Movie.2020.IMAX.1080p.WEB-DL.x264-GRP')).toBe(true);
		expect(matches(format, 'Movie.2020.Enhanced.1080p.WEB-DL.x264-GRP')).toBe(false);
	});

	it('keeps two lists of alternatives apart', () => {
		const format = [
			spec('ReleaseTitle', '\\bIMAX\\b'),
			spec('ReleaseTitle', '\\bRemastered\\b'),
			spec('Source', 7),
			spec('Source', 8)
		];

		expect(matches(format, 'Movie.2020.Remastered.1080p.WEBRip.x264-GRP')).toBe(true);
		expect(matches(format, 'Movie.2020.1080p.WEBRip.x264-GRP')).toBe(false);
		expect(matches(format, 'Movie.2020.Remastered.1080p.BluRay.x264-GRP')).toBe(false);
	});

	it('knows a remux from another disc rip', () => {
		const remux = [
			spec('Source', 9, { required: true }),
			spec('QualityModifier', 5, { required: true })
		];
		const encode = [
			spec('Source', 9, { required: true }),
			spec('QualityModifier', 5, { required: true, negate: true })
		];
		const [disc, rip] = [
			'Movie.2020.1080p.BluRay.REMUX.AVC.DTS-HD.MA.5.1-GRP',
			'Movie.2020.1080p.BluRay.x264-GRP'
		];

		expect([matches(remux, disc), matches(remux, rip)]).toEqual([true, false]);
		expect([matches(encode, disc), matches(encode, rip)]).toEqual([false, true]);
	});

	it('leaves out a format it cannot translate whole, and says why', () => {
		const issue = (...specifications: ArrFormatSpecification[]) =>
			convertFormat({ id: 1, name: 'x', specifications }, context);

		expect(issue(spec('Language', 2))).toMatchObject({
			conditions: [{ type: 'language', language: 'fr' }]
		});
		expect(issue(spec('Language', -2))).toEqual({ issue: 'original_language' });
		expect(issue(spec('Language', 99))).toEqual({ issue: 'language' });
		expect(issue(spec('ReleaseTitle', '(a+)+b'))).toEqual({ issue: 'pattern' });
		expect(issue(spec('IndexerFlag', 1), spec('Resolution', 1080))).toEqual({
			issue: 'condition'
		});
		expect(
			issue(spec('Source', 7), spec('Source', 8), spec('Resolution', 720), spec('Resolution', 1080))
		).toEqual({ issue: 'combination' });
	});
});

describe('quality profiles', () => {
	const quality = (
		id: number,
		source: string,
		resolution: number,
		modifier = 'none',
		allowed = true
	) => ({
		allowed,
		quality: { id, name: `${source}-${resolution}`, source, resolution, modifier }
	});
	const group = (id: number, ...items: ReturnType<typeof quality>[]) => ({
		id,
		allowed: true,
		items
	});
	const profile = (overrides: Partial<ArrProfile> = {}): ArrProfile => ({
		id: 1,
		name: 'HD',
		upgradeAllowed: true,
		cutoff: 7,
		items: [
			quality(1, 'tv', 480, 'none', false),
			quality(4, 'tv', 720),
			group(1001, quality(5, 'webdl', 720), quality(14, 'webrip', 720)),
			quality(6, 'bluray', 720),
			group(1002, quality(3, 'webdl', 1080), quality(15, 'webrip', 1080)),
			quality(7, 'bluray', 1080),
			quality(30, 'bluray', 1080, 'remux', false),
			quality(31, 'bluray', 2160, 'remux', false)
		],
		minFormatScore: 0,
		cutoffFormatScore: 0,
		formatItems: [],
		...overrides
	});

	const score = (arr: ArrProfile, release: string, formats = new Map<number, string>()) =>
		scoreRelease(release, {
			id: 'p',
			...convertProfile(arr, formats)
		} as unknown as ScoringProfile);

	it('ranks the qualities as the list does, and refuses those it does not allow', () => {
		const ladder = [
			'Movie.2020.720p.HDTV.x264-GRP',
			'Movie.2020.720p.WEB-DL.x264-GRP',
			'Movie.2020.720p.BluRay.x264-GRP',
			'Movie.2020.1080p.WEB-DL.x264-GRP',
			'Movie.2020.1080p.BluRay.x264-GRP'
		].map((release) => score(profile(), release));

		expect(ladder.every(({ meetsMinimum }) => meetsMinimum)).toBe(true);
		const totals = ladder.map(({ totalScore }) => totalScore);
		expect(totals).toEqual([...totals].sort((a, b) => a - b));
		expect(new Set(totals).size).toBe(totals.length);
		// The two of a group are worth the same.
		expect(score(profile(), 'Movie.2020.1080p.WEBRip.x264-GRP').totalScore).toBe(totals[3]);
		// The cutoff is where upgrading stops.
		expect(convertProfile(profile(), new Map()).upgradeUntilScore).toBe(totals[4]);

		for (const release of [
			'Movie.2020.480p.HDTV.x264-GRP',
			'Movie.2020.1080p.BluRay.REMUX.AVC-GRP',
			'Movie.2020.2160p.WEB-DL.x265-GRP',
			'Movie.2020.HDCAM.x264-GRP'
		]) {
			expect(score(profile(), release).isBanned, release).toBe(true);
		}
	});

	it('never lets a format lift a release above a better quality', () => {
		active.formats = [
			{
				id: 'good',
				name: 'good',
				category: 'other',
				tags: [],
				conditions: [
					{ name: 'g', type: 'release_group', pattern: '^GOOD$', required: true, negate: false }
				]
			},
			{
				id: 'never',
				name: 'never',
				category: 'other',
				tags: [],
				conditions: [
					{ name: 'n', type: 'release_group', pattern: '^BAD$', required: true, negate: false }
				]
			}
		];
		const arr = profile({
			formatItems: [
				{ format: 1, name: 'good', score: 1700 },
				{ format: 2, name: 'never', score: -10000 },
				{ format: 3, name: 'left out', score: 500 }
			]
		});
		const ids = new Map([
			[1, 'good'],
			[2, 'never']
		]);
		const total = (release: string) => score(arr, release, ids).totalScore;

		expect(total('Movie.2020.720p.WEB-DL.x264-GOOD')).toBe(
			total('Movie.2020.720p.WEB-DL.x264-GRP') + 1700
		);
		expect(total('Movie.2020.720p.BluRay.x264-GOOD')).toBeLessThan(
			total('Movie.2020.1080p.WEB-DL.x264-GRP')
		);
		expect(score(arr, 'Movie.2020.1080p.BluRay.x264-BAD', ids).isBanned).toBe(true);
	});

	it('asks for the least format score on top of the lowest quality', () => {
		const strict = profile({ minFormatScore: 100 });

		expect(score(strict, 'Movie.2020.720p.HDTV.x264-GRP').meetsMinimum).toBe(false);
	});
});

describe('download clients', () => {
	const client = (implementation: string, fields: Record<string, unknown>): ArrDownloadClient => ({
		id: 1,
		name: 'Client',
		enable: true,
		priority: 2,
		implementation,
		fields: Object.entries({ host: 'box', port: 8080, ...fields }).map(([name, value]) => ({
			name,
			value
		}))
	});

	it('takes the category and the paths, and asks for a hidden password', () => {
		const qbittorrent = client('QBittorrent', {
			username: 'admin',
			password: '********',
			tvCategory: 'tv-sonarr',
			recentTvPriority: 1,
			initialState: 2
		});
		const mappings = [{ host: 'BOX', remotePath: '/downloads/', localPath: '/data/' }];

		expect(needsSecret(qbittorrent)).toBe(true);
		expect(convertClient(qbittorrent, 'sonarr', mappings)).toMatchObject({
			implementation: 'qbittorrent',
			host: 'box',
			port: 8080,
			priority: 2,
			username: 'admin',
			password: null,
			tvCategory: 'tv-sonarr',
			recentPriority: 'high',
			olderPriority: 'normal',
			initialState: 'pause',
			downloadPathRemote: '/downloads/',
			downloadPathLocal: '/data/'
		});
		expect(convertClient(qbittorrent, 'sonarr', mappings, 'typed')?.password).toBe('typed');
	});

	it('uses the API key of SABnzbd, and leaves out what it does not know', () => {
		const sabnzbd = client('Sabnzbd', { apiKey: 'abc', movieCategory: 'movies' });

		expect(needsSecret(sabnzbd)).toBe(false);
		expect(convertClient(sabnzbd, 'radarr', [])).toMatchObject({
			implementation: 'sabnzbd',
			password: 'abc',
			movieCategory: 'movies'
		});
		expect(convertClient(client('TorrentBlackhole', {}), 'radarr', [])).toBeNull();
	});
});
