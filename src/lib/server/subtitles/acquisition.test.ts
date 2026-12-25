import { describe, expect, it } from 'vitest';
import {
	releaseNamesOtherEpisode,
	CandidateDownloadError,
	CandidateRefusedError,
	downloadFirstAvailable,
	selectBestCandidate,
	selectCandidates,
	type SearchResultLike
} from './acquisition';
import { DEFAULT_DOWNLOAD_ATTEMPTS } from './download-attempts';

function result(overrides: Partial<SearchResultLike> = {}): SearchResultLike {
	return {
		language: 'en',
		isForced: false,
		isHearingImpaired: false,
		matchScore: 90,
		...overrides
	};
}

const regularEn = { tag: 'en', variant: 'regular', accessibility: 'any' } as const;
const forcedEn = { tag: 'en', variant: 'forced', accessibility: 'any' } as const;
const anyEn = { tag: 'en', variant: 'both', accessibility: 'any' } as const;

describe('selectCandidates', () => {
	it('keeps only tuple-valid results and sorts by score descending', () => {
		const results = [
			result({ matchScore: 80 }),
			result({ matchScore: 95, isForced: true }), // wrong variant
			result({ matchScore: 90 }),
			result({ matchScore: 99, language: 'fr' }) // wrong language
		];

		expect(selectCandidates(results, regularEn, 70).map((r) => r.matchScore)).toEqual([90, 80]);
	});

	it('applies the threshold after the tuple', () => {
		const results = [result({ matchScore: 69 }), result({ matchScore: 70 })];
		expect(selectCandidates(results, regularEn, 70)).toHaveLength(1);
	});
});

describe('selectBestCandidate', () => {
	it('returns the highest-scoring acceptable candidate', () => {
		const selection = selectBestCandidate(
			[result({ matchScore: 75 }), result({ matchScore: 95 }), result({ matchScore: 85 })],
			regularEn,
			70
		);

		expect(selection.best?.matchScore).toBe(95);
		expect(selection.bestRejected).toBeUndefined();
	});

	it('does not let a forced candidate fill a regular requirement', () => {
		const selection = selectBestCandidate(
			[result({ matchScore: 99, isForced: true })],
			regularEn,
			70
		);

		expect(selection.best).toBeUndefined();
		expect(selection.bestRejected?.reason).toBe('requirement');
		expect(selection.bestRejected?.result.matchScore).toBe(99);
	});

	it('does not let a regular candidate fill a forced requirement', () => {
		const selection = selectBestCandidate(
			[result({ matchScore: 99, isForced: false })],
			forcedEn,
			70
		);

		expect(selection.best).toBeUndefined();
		expect(selection.bestRejected?.reason).toBe('requirement');
	});

	it('accepts either variant for a both requirement', () => {
		expect(
			selectBestCandidate([result({ isForced: true, matchScore: 90 })], anyEn, 70).best
		).toBeDefined();
		expect(
			selectBestCandidate([result({ isForced: false, matchScore: 90 })], anyEn, 70).best
		).toBeDefined();
	});

	it('reports threshold rejection with the best rejected score', () => {
		const selection = selectBestCandidate(
			[result({ matchScore: 40 }), result({ matchScore: 55 })],
			regularEn,
			70
		);

		expect(selection.best).toBeUndefined();
		expect(selection.bestRejected?.reason).toBe('threshold');
		expect(selection.bestRejected?.result.matchScore).toBe(55);
	});

	it('prefers the highest-scoring rejected result regardless of reason', () => {
		const selection = selectBestCandidate(
			[
				result({ matchScore: 30, language: 'fr' }), // tuple failure
				result({ matchScore: 65 }) // below threshold
			],
			regularEn,
			70
		);

		expect(selection.bestRejected?.reason).toBe('threshold');
		expect(selection.bestRejected?.result.matchScore).toBe(65);
	});

	it('returns an empty selection when there are no results', () => {
		expect(selectBestCandidate([], regularEn, 70)).toEqual({});
	});

	it('honours the HI requirement tuple', () => {
		const requireHi = { tag: 'en', variant: 'regular', accessibility: 'require-hi' } as const;
		expect(
			selectBestCandidate([result({ isHearingImpaired: false })], requireHi, 70).best
		).toBeUndefined();
		expect(
			selectBestCandidate([result({ isHearingImpaired: true })], requireHi, 70).best
		).toBeDefined();
	});
});

describe('downloadFirstAvailable', () => {
	it('downloads the best candidate when it works', async () => {
		const tried: number[] = [];
		const outcome = await downloadFirstAvailable([1, 2, 3], async (n) => {
			tried.push(n);
			return `file ${n}`;
		});

		expect(tried).toEqual([1]);
		expect(outcome).toEqual({ candidate: 1, result: 'file 1', failures: [] });
	});

	it('falls through to the next candidate when a download fails', async () => {
		const outcome = await downloadFirstAvailable([1, 2, 3], async (n) => {
			if (n === 1) throw new Error('Subtitle zip archive has no entry for S04E02');
			return `file ${n}`;
		});

		expect(outcome.candidate).toBe(2);
		expect(outcome.result).toBe('file 2');
		expect(outcome.failures).toEqual([
			{ candidate: 1, error: 'Subtitle zip archive has no entry for S04E02' }
		]);
	});

	it('stops after the attempt cap and reports every failure', async () => {
		const tried: number[] = [];
		const attempt = downloadFirstAvailable([1, 2, 3, 4, 5], async (n) => {
			tried.push(n);
			throw new Error(`broken ${n}`);
		});

		await expect(attempt).rejects.toBeInstanceOf(CandidateDownloadError);
		await expect(attempt).rejects.toThrow('broken 1 (and 2 more candidates failed)');
		expect(tried).toEqual([1, 2, 3].slice(0, DEFAULT_DOWNLOAD_ATTEMPTS));
	});

	it('honours the attempt cap the caller resolved from the settings', async () => {
		const tried: number[] = [];
		const attempt = downloadFirstAvailable(
			[1, 2, 3, 4],
			async (n) => {
				tried.push(n);
				throw new Error(`broken ${n}`);
			},
			1
		);

		await expect(attempt).rejects.toBeInstanceOf(CandidateDownloadError);
		expect(tried).toEqual([1]);
	});

	it('spends no attempt on a candidate that is refused without a download', async () => {
		const outcome = await downloadFirstAvailable(
			[1, 2, 3, 4],
			async (n) => {
				if (n < 4) throw new CandidateRefusedError('Known to lack the episode');
				return `file ${n}`;
			},
			1
		);
		expect(outcome.candidate).toBe(4);
		expect(outcome.failures).toHaveLength(3);
	});

	it('tells an item that nothing fits from one whose downloads failed', async () => {
		const refuse = async () => {
			throw new CandidateRefusedError('Known to lack the episode');
		};
		await expect(downloadFirstAvailable([1, 2], refuse)).rejects.toMatchObject({
			allRefused: true
		});
		await expect(
			downloadFirstAvailable([1, 2], async (n) => {
				if (n === 1) return refuse();
				throw new Error('Too many requests');
			})
		).rejects.toMatchObject({
			allRefused: false,
			message: 'Too many requests (and 1 more candidate failed)'
		});
	});

	it('keeps the original message when only one candidate was tried', async () => {
		await expect(
			downloadFirstAvailable([1], async () => {
				throw new Error('No subtitle file found in zip archive');
			})
		).rejects.toThrow(/^No subtitle file found in zip archive$/);
	});
});

describe('releaseNamesOtherEpisode', () => {
	const target = { season: 1, episodeNumbers: [12], absoluteEpisode: 12 };

	it('refuses a release that names another episode', () => {
		expect(
			releaseNamesOtherEpisode(
				'[Crunchyroll] Dragon Quest: The Adventure of Dai (2020) - 37',
				target
			)
		).toBe('episode 37');
		expect(releaseNamesOtherEpisode('Show.S01E05.1080p.WEB-GRP', target)).toBe('S01E05');
	});

	it('accepts this episode, a pack that holds it and a name without an episode', () => {
		expect(releaseNamesOtherEpisode('Show.S01E12.1080p.WEB-GRP', target)).toBeNull();
		expect(releaseNamesOtherEpisode('[Group] Show - 12 (1080p)', target)).toBeNull();
		expect(releaseNamesOtherEpisode('Show.S01E01-E24.1080p', target)).toBeNull();
		expect(releaseNamesOtherEpisode('Show Season 1 Complete', target)).toBeNull();
		expect(releaseNamesOtherEpisode('WEB-DL', target)).toBeNull();
		expect(releaseNamesOtherEpisode(undefined, target)).toBeNull();
	});

	it('accepts an anime absolute number and leaves another season numbering alone', () => {
		const later = { season: 2, episodeNumbers: [1], absoluteEpisode: 26 };
		expect(releaseNamesOtherEpisode('[Group] Show - 26 (1080p)', later)).toBeNull();
		expect(releaseNamesOtherEpisode('Show.S04E01.1080p', later)).toBeNull();
	});

	it('accepts a multi-episode file when the release names any of its episodes', () => {
		expect(
			releaseNamesOtherEpisode('Show.S01E13.1080p', { season: 1, episodeNumbers: [12, 13] })
		).toBeNull();
	});
});
