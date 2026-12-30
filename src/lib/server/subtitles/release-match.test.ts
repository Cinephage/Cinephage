import { describe, expect, it } from 'vitest';
import {
	compareReleases,
	detectCut,
	parseReleaseFacts,
	toSourceFamily,
	videoReleaseFacts
} from './release-match';

describe('release-match', () => {
	it('maps source spellings to families', () => {
		expect(toSourceFamily('webdl')).toBe('web');
		expect(toSourceFamily('WEBRip')).toBe('web');
		expect(toSourceFamily('remux')).toBe('bluray');
		expect(toSourceFamily('BluRay')).toBe('bluray');
		expect(toSourceFamily('unknown')).toBeUndefined();
	});

	it('detects runtime-changing cuts only', () => {
		expect(detectCut('Anchorman.2.2013.Super.Sized.R-Rated.1080p.BluRay.x264-SPARKS')).toBe(
			'extended'
		);
		expect(detectCut('Movie.2010.UNRATED.1080p.BluRay')).toBe('extended');
		expect(detectCut("Movie.2010.Director's.Cut.1080p")).toBe('directors-cut');
		expect(detectCut('Movie.2010.REMASTERED.1080p.BluRay')).toBeUndefined();
		expect(detectCut('Movie.2010.IMAX.2160p.WEB-DL')).toBeUndefined();
	});

	it('prefers stored file fields over parsing', () => {
		const facts = videoReleaseFacts({
			relativePath: 'Anchorman 2 (2013)/Anchorman 2 (2013) Bluray-1080p.mkv',
			sceneName: 'Anchorman.2.The.Legend.Continues.2013.EXTENDED.1080p.BluRay.x264-SPARKS',
			releaseGroup: 'SPARKS',
			quality: { source: 'bluray' }
		});
		expect(facts).toMatchObject({ releaseGroup: 'SPARKS', source: 'bluray', cut: 'extended' });
	});

	it('flags a theatrical subtitle against an extended file', () => {
		const video = parseReleaseFacts('Anchorman.2.2013.EXTENDED.1080p.BluRay.x264-SPARKS');
		const sub = parseReleaseFacts('Anchorman.2.The.Legend.Continues.2013.1080p.BluRay.x264-SPARKS');
		expect(compareReleases(video, sub)).toEqual({
			groupMatch: true,
			sourceMatch: true,
			cutMismatch: true
		});
	});

	it('flags a source mismatch but not a matching cut', () => {
		const video = parseReleaseFacts('Movie.2020.1080p.WEB-DL.DDP5.1.H.264-NTb');
		const sub = parseReleaseFacts('Movie.2020.1080p.BluRay.x264-GROUP');
		expect(compareReleases(video, sub)).toEqual({
			groupMatch: false,
			sourceMatch: false,
			cutMismatch: false
		});
	});

	it('makes no cut judgement without a subtitle release name', () => {
		const video = parseReleaseFacts('Movie.2020.EXTENDED.1080p.BluRay-X');
		expect(compareReleases(video, {}).cutMismatch).toBe(false);
	});
});

describe('release groups in another script', () => {
	const compare = (video: string, subtitle: string) =>
		compareReleases({ releaseGroup: video }, { releaseGroup: subtitle }).groupMatch;

	it('tells them apart', () => {
		expect(compare('Маяк', 'МАЯК')).toBe(true);
		expect(compare('Маяк', 'Берег')).toBe(false);
	});
});
