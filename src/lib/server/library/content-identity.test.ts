import { beforeEach, describe, expect, it, vi } from 'vitest';

const runFFprobeMock = vi.hoisted(() => vi.fn());

vi.mock('./ffprobe.js', async (importOriginal) => {
	const actual = await importOriginal<typeof import('./ffprobe.js')>();
	return { ...actual, runFFprobe: runFFprobeMock };
});

const { contentAlreadyPresent } = await import('./content-identity.js');
const { mediaInfoService } = await import('./media-info.js');

const MEDIA_INFO = {
	containerFormat: 'mkv',
	videoCodec: 'hevc',
	videoBitDepth: 10,
	width: 3840,
	height: 2160,
	runtime: 7200,
	audioCodec: 'eac3',
	audioChannels: 6,
	audioLanguages: ['eng'],
	subtitleLanguages: ['eng', 'spa']
};

describe('contentAlreadyPresent', () => {
	it('matches on infoHash alone, even with differing size/mediaInfo', () => {
		expect(
			contentAlreadyPresent({ infoHash: 'abc123', size: 1, mediaInfo: null }, 'abc123', 999, null)
		).toBe(true);
	});

	it('still matches on size/mediaInfo when infoHash differs (same bytes re-grabbed from a different release)', () => {
		expect(
			contentAlreadyPresent(
				{ infoHash: 'abc123', size: 100, mediaInfo: MEDIA_INFO },
				'def456',
				100,
				MEDIA_INFO
			)
		).toBe(true);
	});

	it('does not match when infoHash differs and mediaInfo also differs', () => {
		expect(
			contentAlreadyPresent(
				{ infoHash: 'abc123', size: 100, mediaInfo: MEDIA_INFO },
				'def456',
				100,
				{ ...MEDIA_INFO, videoCodec: 'avc' }
			)
		).toBe(false);
	});

	it('falls back to size + mediaInfo equality when no infoHash is available', () => {
		expect(
			contentAlreadyPresent({ infoHash: null, size: 100, mediaInfo: MEDIA_INFO }, null, 100, {
				...MEDIA_INFO
			})
		).toBe(true);
	});

	it('does not match when mediaInfo differs (e.g. a real upgrade)', () => {
		expect(
			contentAlreadyPresent({ infoHash: null, size: 100, mediaInfo: MEDIA_INFO }, null, 100, {
				...MEDIA_INFO,
				videoCodec: 'avc'
			})
		).toBe(false);
	});

	it('does not match when sizes differ', () => {
		expect(
			contentAlreadyPresent(
				{ infoHash: null, size: 100, mediaInfo: MEDIA_INFO },
				null,
				200,
				MEDIA_INFO
			)
		).toBe(false);
	});

	it('does not match when mediaInfo is missing on either side', () => {
		expect(
			contentAlreadyPresent({ infoHash: null, size: 100, mediaInfo: null }, null, 100, MEDIA_INFO)
		).toBe(false);
		expect(
			contentAlreadyPresent({ infoHash: null, size: 100, mediaInfo: MEDIA_INFO }, null, 100, null)
		).toBe(false);
	});

	it('treats array fields order-sensitively but value-equal arrays as equal', () => {
		expect(
			contentAlreadyPresent({ infoHash: null, size: 100, mediaInfo: MEDIA_INFO }, null, 100, {
				...MEDIA_INFO,
				audioLanguages: ['eng'],
				subtitleLanguages: ['eng', 'spa']
			})
		).toBe(true);
		expect(
			contentAlreadyPresent({ infoHash: null, size: 100, mediaInfo: MEDIA_INFO }, null, 100, {
				...MEDIA_INFO,
				subtitleLanguages: ['spa', 'eng']
			})
		).toBe(false);
	});

	it('skips the size/mediaInfo fallback for .strm candidates even when they match exactly', () => {
		expect(
			contentAlreadyPresent(
				{ infoHash: null, size: 100, mediaInfo: MEDIA_INFO },
				null,
				100,
				MEDIA_INFO,
				true
			)
		).toBe(false);
	});

	it('still trusts an infoHash match for .strm candidates', () => {
		expect(
			contentAlreadyPresent(
				{ infoHash: 'abc123', size: 100, mediaInfo: MEDIA_INFO },
				'abc123',
				999,
				null,
				true
			)
		).toBe(true);
	});
});

/**
 * The fallback as the import uses it: the candidate is a fresh probe of the
 * downloaded file, the library side is a row read back from the database. Both
 * are built by the real probe parser, the library side goes through JSON.
 */
describe('contentAlreadyPresent with probed media info', () => {
	type ProbedInfo = NonNullable<Awaited<ReturnType<typeof mediaInfoService.extractMediaInfo>>>;

	interface ProbeOptions {
		secondAudioChannels?: number;
		chapterTitle?: string;
		chapters?: boolean;
		swapSubtitles?: boolean;
		commentaryTitle?: string;
	}

	function ffprobeOutput(options: ProbeOptions = {}) {
		const subtitles = [
			{
				index: 3,
				codec_type: 'subtitle',
				codec_name: 'subrip',
				disposition: { default: 1, forced: 0 },
				tags: { language: 'eng' }
			},
			{
				index: 4,
				codec_type: 'subtitle',
				codec_name: 'hdmv_pgs_subtitle',
				disposition: { default: 0, forced: 1 },
				tags: { language: 'eng' }
			}
		];
		return {
			streams: [
				{
					index: 0,
					codec_type: 'video',
					codec_name: 'hevc',
					profile: 'Main 10',
					pix_fmt: 'yuv420p10le',
					width: 3840,
					height: 2160,
					avg_frame_rate: '24000/1001',
					bit_rate: '14000000'
				},
				{
					index: 1,
					codec_type: 'audio',
					codec_name: 'eac3',
					channels: 6,
					channel_layout: '5.1(side)',
					bit_rate: '640000',
					disposition: { default: 1 },
					tags: { language: 'eng' }
				},
				{
					index: 2,
					codec_type: 'audio',
					codec_name: 'aac',
					channels: options.secondAudioChannels ?? 2,
					disposition: { default: 0 },
					tags: { language: 'eng', title: options.commentaryTitle }
				},
				...(options.swapSubtitles ? [subtitles[1], subtitles[0]] : subtitles)
			],
			chapters:
				options.chapters === false
					? []
					: [
							{
								id: 1,
								time_base: '1/1000000000',
								start: 0,
								start_time: '0.000000',
								end: 3600000000000,
								end_time: '3600.000000',
								tags: { title: options.chapterTitle ?? 'Opening' }
							},
							{
								id: 2,
								time_base: '1/1000000000',
								start: 3600000000000,
								start_time: '3600.000000',
								end: 7200500000000,
								end_time: '7200.500000'
							}
						],
			format: {
				filename: '/downloads/Film.mkv',
				nb_streams: 5,
				nb_programs: 0,
				format_name: 'matroska,webm',
				format_long_name: 'Matroska / WebM',
				duration: '7200.500000',
				bit_rate: '15000000',
				probe_score: 100
			}
		};
	}

	/** A fresh probe, as the import holds it for the downloaded file. */
	async function probe(options: ProbeOptions = {}): Promise<ProbedInfo> {
		runFFprobeMock.mockResolvedValue(ffprobeOutput(options));
		const info = await mediaInfoService.extractMediaInfo('/downloads/Film.mkv');
		if (!info) throw new Error('probe fixture produced no media info');
		return info;
	}

	/** The same probe as a library row: stored as JSON and read back. */
	async function storedRow(options: ProbeOptions = {}): Promise<ProbedInfo> {
		return JSON.parse(JSON.stringify(await probe(options)));
	}

	/** A row probed before the per-track inventory and the chapters were stored. */
	function withoutLaterDetails(info: ProbedInfo): ProbedInfo {
		const { streams: _streams, chapters: _chapters, ...summary } = info;
		return summary;
	}

	function present(existing: ProbedInfo, candidate: ProbedInfo): boolean {
		return contentAlreadyPresent(
			{ infoHash: null, size: 100, mediaInfo: existing },
			null,
			100,
			candidate
		);
	}

	beforeEach(() => {
		runFFprobeMock.mockReset();
	});

	it('builds fixtures that carry the per-track inventory and chapters', async () => {
		const info = await probe();
		expect(info.streams?.audio).toHaveLength(2);
		expect(info.streams?.subtitle).toHaveLength(2);
		expect(info.chapters).toHaveLength(2);
	});

	it('recognises the same file when both sides carry the inventory and chapters', async () => {
		expect(present(await storedRow(), await probe())).toBe(true);
	});

	it('recognises the same file when it has no chapters', async () => {
		expect(present(await storedRow({ chapters: false }), await probe({ chapters: false }))).toBe(
			true
		);
	});

	it('does not depend on the order of object keys', async () => {
		const row = await storedRow();
		const reversed = Object.fromEntries(Object.entries(row).reverse()) as ProbedInfo;
		reversed.streams = Object.fromEntries(
			Object.entries(row.streams!).reverse()
		) as unknown as ProbedInfo['streams'];
		expect(present(reversed, await probe())).toBe(true);
	});

	it('still requires the same size', async () => {
		expect(
			contentAlreadyPresent(
				{ infoHash: null, size: 100, mediaInfo: await storedRow() },
				null,
				101,
				await probe()
			)
		).toBe(false);
	});

	describe('a real difference that only the per-track details show', () => {
		it('tells files apart by a secondary audio track', async () => {
			const existing = await storedRow();
			const candidate = await probe({ secondAudioChannels: 6 });
			// The summary only describes the primary audio track, so it is the
			// same for both files.
			expect(withoutLaterDetails(candidate)).toEqual(withoutLaterDetails(await probe()));
			expect(present(existing, candidate)).toBe(false);
		});

		it('tells files apart by a track property only one of them has', async () => {
			expect(present(await storedRow(), await probe({ commentaryTitle: 'Commentary' }))).toBe(
				false
			);
			expect(present(await storedRow({ commentaryTitle: 'Commentary' }), await probe())).toBe(
				false
			);
		});

		it('tells files apart by the order of their tracks', async () => {
			expect(present(await storedRow(), await probe({ swapSubtitles: true }))).toBe(false);
		});

		it('tells files apart by a chapter', async () => {
			expect(present(await storedRow(), await probe({ chapterTitle: 'Prologue' }))).toBe(false);
			expect(present(await storedRow(), await probe({ chapters: false }))).toBe(false);
		});
	});

	describe('a library row probed before the inventory and chapters were stored', () => {
		it('matches a fresh probe of the same file on the summary fields', async () => {
			expect(present(withoutLaterDetails(await storedRow()), await probe())).toBe(true);
		});

		it('matches when the row has the inventory but no chapters yet', async () => {
			const { chapters: _chapters, ...row } = await storedRow();
			expect(present(row, await probe())).toBe(true);
		});

		it('does not take a row probed without chapters for one that predates them', async () => {
			// The probe stores an empty list for a file without chapters, so
			// only a missing key means that the row is older.
			const row = await storedRow({ chapters: false });
			expect(row.chapters).toEqual([]);
			expect(present(row, await probe())).toBe(false);
		});

		it('still does not match when a summary field differs', async () => {
			const row = withoutLaterDetails(await storedRow());
			expect(present({ ...row, audioChannels: 2 }, await probe())).toBe(false);
			expect(present({ ...row, audioLanguages: ['eng'] }, await probe())).toBe(false);
		});

		it('still does not match when a summary field exists on one side only', async () => {
			const row = withoutLaterDetails(await storedRow());
			expect(present({ ...row, videoHdrFormat: 'HDR10' }, await probe())).toBe(false);
			const { videoProfile: _videoProfile, ...withoutProfile } = row;
			expect(present(withoutProfile, await probe())).toBe(false);
		});

		it('cannot see a difference that only the per-track details would show', async () => {
			// Same limit as before the inventory existed: with nothing to compare
			// it against, size plus summary decide.
			const row = withoutLaterDetails(await storedRow());
			expect(present(row, await probe({ secondAudioChannels: 6 }))).toBe(true);
		});

		it('does not extend this to a candidate without the details', async () => {
			// Only a library row can predate them; a candidate is probed during
			// the import and always carries both.
			expect(present(await storedRow(), withoutLaterDetails(await probe()))).toBe(false);
		});
	});
});
