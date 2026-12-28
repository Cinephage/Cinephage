import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { SubtitleRequirement } from '#lib/shared/language-profile.js';

const settings = vi.hoisted(() => ({
	extractEmbeddedTextSubtitles: true,
	extractEmbeddedImageSubtitles: false
}));
const extractForEpisode = vi.hoisted(() => vi.fn());
const extractForMovie = vi.hoisted(() => vi.fn());
const resetSearchFailure = vi.hoisted(() => vi.fn());

vi.mock('#lib/logging/index.js', () => ({
	createChildLogger: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn() })
}));
vi.mock('../services/LanguageSettingsService.js', () => ({
	getLanguageSettingsService: () => ({ get: async () => settings })
}));
vi.mock('../services/SubtitleDownloadService.js', () => ({
	getSubtitleDownloadService: () => ({
		extractEmbeddedForEpisode: extractForEpisode,
		extractEmbeddedForMovie: extractForMovie
	})
}));
vi.mock('../subtitle-search-state.js', () => ({ resetSearchFailure }));

const { extractMissingFromEmbeddedTracks, resetEmbeddedAttempts } = await import('./acquire.js');
const { TrackReads } = await import('./track-reads.js');

const fr: SubtitleRequirement = { tag: 'fr', variant: 'regular', accessibility: 'any' };
const en: SubtitleRequirement = { tag: 'en', variant: 'regular', accessibility: 'any' };

describe('extractMissingFromEmbeddedTracks', () => {
	beforeEach(() => {
		settings.extractEmbeddedTextSubtitles = true;
		settings.extractEmbeddedImageSubtitles = false;
		extractForEpisode.mockReset();
		extractForMovie.mockReset();
		resetSearchFailure.mockReset();
		resetEmbeddedAttempts();
	});

	it('does nothing while both switches are off', async () => {
		settings.extractEmbeddedTextSubtitles = false;

		const out = await extractMissingFromEmbeddedTracks('episode', 'ep1', [fr]);

		expect(out).toEqual({ extracted: [], remaining: [fr] });
		expect(extractForEpisode).not.toHaveBeenCalled();
	});

	it('satisfies what the video has and leaves the rest to the providers', async () => {
		extractForEpisode.mockImplementation(async (_id: string, r: SubtitleRequirement) =>
			r.tag === 'fr' ? { subtitleId: 's1', language: 'fr', path: '/x.fr.srt' } : null
		);

		const out = await extractMissingFromEmbeddedTracks('episode', 'ep1', [fr, en]);

		expect(out.extracted.map((e) => e.requirement)).toEqual([fr]);
		expect(out.remaining).toEqual([en]);
		expect(extractForEpisode).toHaveBeenCalledWith('ep1', fr, {
			allowText: true,
			allowImage: false,
			search: { requirements: [fr, en], reads: expect.any(TrackReads) }
		});
		// The same reads serve every language: the video is not read once for each.
		const searches = extractForEpisode.mock.calls.map(([, , opts]) => opts.search.reads);
		expect(new Set(searches).size).toBe(1);
		expect(resetSearchFailure).toHaveBeenCalledWith('episode', 'ep1', expect.any(String));
	});

	it('does not read the video again for a requirement it could not satisfy', async () => {
		extractForMovie.mockResolvedValue(null);

		await extractMissingFromEmbeddedTracks('movie', 'm1', [fr]);
		const again = await extractMissingFromEmbeddedTracks('movie', 'm1', [fr]);

		expect(again.remaining).toEqual([fr]);
		expect(extractForMovie).toHaveBeenCalledTimes(1);
	});

	it('tries again once the switches change', async () => {
		extractForMovie.mockResolvedValue(null);
		await extractMissingFromEmbeddedTracks('movie', 'm1', [fr]);

		settings.extractEmbeddedImageSubtitles = true;
		await extractMissingFromEmbeddedTracks('movie', 'm1', [fr]);

		expect(extractForMovie).toHaveBeenCalledTimes(2);
	});

	it('treats an extraction error as a miss', async () => {
		extractForMovie.mockRejectedValue(new Error('disk gone'));

		const out = await extractMissingFromEmbeddedTracks('movie', 'm1', [fr]);

		expect(out).toEqual({ extracted: [], remaining: [fr] });
	});
});
