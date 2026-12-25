import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { EffectiveAudioPreference } from '#lib/server/languages/audio-preference.js';

const { resolveMock } = vi.hoisted(() => ({ resolveMock: vi.fn() }));

vi.mock('#lib/server/languages/audio-preference-resolver.js', () => ({
	resolveAudioPreferenceForItem: resolveMock
}));

import { LanguageStage } from './LanguageStage';
import type { GrabDecisionContext } from './types';

function preference(overrides: Partial<EffectiveAudioPreference> = {}): EffectiveAudioPreference {
	return {
		preferOriginal: false,
		languages: ['es', 'en'],
		originalLanguage: null,
		mode: 'prefer',
		...overrides
	};
}

function ctx(title: string, force = false): GrabDecisionContext {
	return {
		release: { title },
		target: { type: 'movie', movieId: 'movie-1' },
		existingFiles: [],
		profile: {} as GrabDecisionContext['profile'],
		options: force
			? ({ force: true } as GrabDecisionContext['options'])
			: ({} as GrabDecisionContext['options']),
		computed: {}
	};
}

let stage: LanguageStage;

beforeEach(() => {
	resolveMock.mockReset();
	stage = new LanguageStage();
});

describe('LanguageStage (require-mode gate)', () => {
	it('accepts everything in prefer mode (soft policy)', async () => {
		resolveMock.mockResolvedValue(preference({ mode: 'prefer' }));
		const result = await stage.evaluate(ctx('Movie.2026.GERMAN.1080p.x264-GROUP'));
		expect(result.accepted).toBe(true);
	});

	it('rejects an affirmatively contradicting title in require mode', async () => {
		resolveMock.mockResolvedValue(preference({ mode: 'require' }));
		const result = await stage.evaluate(ctx('Movie.2026.iTA-GERMAN.1080p.WEB-DL.x264-GROUP'));
		expect(result.accepted).toBe(false);
		expect(result.reason).toContain('language requirement');
	});

	it('accepts an untagged title in require mode (no evidence, no rejection)', async () => {
		resolveMock.mockResolvedValue(preference({ mode: 'require' }));
		const result = await stage.evaluate(ctx('Movie.2026.1080p.WEB-DL.x264-GROUP'));
		expect(result.accepted).toBe(true);
	});

	it('accepts a multi-audio pack in require mode (contents unknowable)', async () => {
		resolveMock.mockResolvedValue(preference({ mode: 'require' }));
		const result = await stage.evaluate(ctx('Movie.2026.MULTi.1080p.WEB-DL.x264-GROUP'));
		expect(result.accepted).toBe(true);
	});

	it('accepts a title evidencing a preferred language in require mode', async () => {
		resolveMock.mockResolvedValue(preference({ mode: 'require' }));
		const result = await stage.evaluate(ctx('Movie.2026.DUAL.ESP-ENG.1080p.WEB-DL.x264'));
		expect(result.accepted).toBe(true);
	});

	it('rejects a VOSTFR release when French audio is required', async () => {
		resolveMock.mockResolvedValue(
			preference({ mode: 'require', languages: ['fr'], originalLanguage: 'en' })
		);
		const result = await stage.evaluate(ctx('Movie.2026.VOSTFR.1080p.WEB.x264-GROUP'));
		expect(result.accepted).toBe(false);
	});

	it.each(['TRUEFRENCH', 'VFQ', 'MULTi.VF2'])(
		'accepts a %s release when French audio is required',
		async (tag) => {
			resolveMock.mockResolvedValue(preference({ mode: 'require', languages: ['fr'] }));
			const result = await stage.evaluate(ctx(`Movie.2026.${tag}.1080p.WEB.x264-GROUP`));
			expect(result.accepted).toBe(true);
		}
	);

	it('accepts a VOSTFR release when the original audio is wanted', async () => {
		resolveMock.mockResolvedValue(
			preference({
				mode: 'require',
				preferOriginal: true,
				originalLanguage: 'ja',
				languages: []
			})
		);
		const result = await stage.evaluate(ctx('Show.2026.S01E01.VOSTFR.1080p.WEB.x264-GROUP'));
		expect(result.accepted).toBe(true);
	});

	it('accepts an original-audio match when preferOriginal is on', async () => {
		resolveMock.mockResolvedValue(
			preference({
				mode: 'require',
				preferOriginal: true,
				originalLanguage: 'ja',
				languages: []
			})
		);
		const result = await stage.evaluate(ctx('Show.2026.1080p.WEB-DL.JPN.AAC-GROUP'));
		expect(result.accepted).toBe(true);
	});

	it('rejects a non-listed original language in require mode', async () => {
		resolveMock.mockResolvedValue(
			preference({
				mode: 'require',
				preferOriginal: true,
				originalLanguage: 'zh',
				languages: ['en', 'es']
			})
		);
		const result = await stage.evaluate(ctx('Movie.2026.CHINESE.1080p.WEB-DL.x264-GROUP'));
		expect(result.accepted).toBe(false);
	});

	it('skips when the preference has no expectation at all', async () => {
		resolveMock.mockResolvedValue(preference({ mode: 'require', languages: [] }));
		const result = await stage.evaluate(ctx('Movie.2026.GERMAN.1080p.x264-GROUP'));
		expect(result.accepted).toBe(true);
	});

	it('does not take a word of the film name for a language tag', async () => {
		// "Italian" is part of the name; the release itself is untagged and an
		// untagged release is never rejected.
		resolveMock.mockResolvedValue(preference({ mode: 'require' }));
		const result = await stage.evaluate(ctx('The.Italian.Job.2003.1080p.BluRay.x264-GROUP'));
		expect(result.accepted).toBe(true);
	});

	it('still judges the tags of a release whose name holds a language word', async () => {
		resolveMock.mockResolvedValue(preference({ mode: 'require' }));
		const unwanted = await stage.evaluate(
			ctx('The.Italian.Job.2003.GERMAN.1080p.BluRay.x264-GROUP')
		);
		expect(unwanted.accepted).toBe(false);
		expect(unwanted.details).toMatchObject({ evidence: ['de'] });

		const wanted = await stage.evaluate(
			ctx('The.Italian.Job.2003.SPANiSH.1080p.BluRay.x264-GROUP')
		);
		expect(wanted.accepted).toBe(true);
	});

	it('judges the German tag an old-style release carries in front of the year', async () => {
		resolveMock.mockResolvedValue(preference({ mode: 'require' }));
		const tagged = await stage.evaluate(ctx('Der.Titel.German.2011.PAL.DVDR-GROUP'));
		expect(tagged.accepted).toBe(false);
		expect(tagged.details).toMatchObject({ evidence: ['de'] });

		// The same position holds a word of the name here: untagged, never rejected.
		const named = await stage.evaluate(ctx('The.Good.German.2006.720p.HDTV.x264-GROUP'));
		expect(named.accepted).toBe(true);
	});

	it('is disabled under force (manual override wins)', () => {
		expect(stage.isEnabled(ctx('Movie.2026.1080p.x264', true))).toBe(false);
	});
});
