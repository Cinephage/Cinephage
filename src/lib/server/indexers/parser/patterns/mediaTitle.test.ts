import { describe, expect, it } from 'vitest';
import { stripMediaTitle } from './mediaTitle';

describe('stripMediaTitle', () => {
	it.each([
		// Film: the name ends at the year
		['The.Italian.Job.2003.1080p.BluRay.x264-GRP', '2003 1080p BluRay x264-GRP'],
		['Some Movie (2019) [1080p] [BluRay]', '(2019) [1080p] [BluRay]'],
		['Some Movie (Some Director) [2019, BDRip 1080p] Dub', '2019, BDRip 1080p] Dub'],
		// Series: the name ends at the season/episode marker
		['Russian.Doll.S01E02.1080p.WEB.H264-GRP', 'S01E02 1080p WEB H264-GRP'],
		['Some.Show.S01.GERMAN.1080p.WEB.H264-GRP', 'S01 GERMAN 1080p WEB H264-GRP'],
		['[Group] Some Show - 01 (1080p) [Multi]', '- 01 (1080p) [Multi]'],
		// Both: whichever comes first
		['Some.Show.2019.S01E02.1080p.WEB.h264-GRP', '2019 S01E02 1080p WEB h264-GRP'],
		['Some Show (2012) de en - S02E05 - Title', '(2012) de en - S02E05 - Title']
	])('cuts the name off %s', (title, expected) => {
		expect(stripMediaTitle(title)).toBe(expected);
	});

	it('takes the first year, so a number in the name never costs a tag', () => {
		expect(stripMediaTitle('Some.Movie.1982.German.Remastered.2019.1080p.BluRay')).toBe(
			'1982 German Remastered 2019 1080p BluRay'
		);
		expect(stripMediaTitle('2001.A.Space.Odyssey.1968.1080p.BluRay')).toBe(
			'2001 A Space Odyssey 1968 1080p BluRay'
		);
	});

	it.each([
		// Old German naming: the tag stands directly in front of the year
		['Der.Titel.German.2011.PAL.DVDR-GRP', 'German 2011 PAL DVDR-GRP'],
		['Der.Titel.German.DL.2011.PAL.DVDR-GRP', 'German DL 2011 PAL DVDR-GRP'],
		['Der Titel German (2011) DVDRip', 'German (2011) DVDRip'],
		// ... but a name that ends in the word stays a name
		['The.Good.German.2006.720p.HDTV.x264-GRP', '2006 720p HDTV x264-GRP'],
		['The.German.2019.720p.BluRay.x264-GRP', '2019 720p BluRay x264-GRP'],
		['German.2019.720p.BluRay.x264-GRP', '2019 720p BluRay x264-GRP'],
		['Broken.English.2007.1080p.BluRay', 'English 2007 1080p BluRay'],
		['Il.Titolo.ITA.ENG.2011.DVDRip', 'ITA ENG 2011 DVDRip'],
		// The same in front of an episode marker
		['Some.Show.German.S01E02.720p.WEB', 'German S01E02 720p WEB'],
		// A tag no name contains ends the name wherever it stands
		['Le.Titre.TRUEFRENCH.Edition.2011.DVDRip', 'TRUEFRENCH Edition 2011 DVDRip'],
		// A bracket of nothing but tags is kept from the name part
		['[ITA] Some Film (2019) 1080p', '[ITA] (2019) 1080p']
	])('keeps the tags in front of the year or episode: %s', (title, expected) => {
		expect(stripMediaTitle(title)).toBe(expected);
	});

	it.each([
		// Neither a year nor a season/episode marker
		['Der.Titel.German.DL.1080p.BluRay.x264-GRP', 'Der Titel German DL 1080p BluRay x264-GRP'],
		['[Group] Some Show [BD 1080p] [Dual Audio]', '[Group] Some Show [BD 1080p] [Dual Audio]'],
		// The only year stands behind the quality tokens
		[
			'Der.Titel.German.DL.1080p.BluRay.x264-GRP.2011',
			'Der Titel German DL 1080p BluRay x264-GRP 2011'
		]
	])(
		'returns the whole normalized title when the name has no end marker: %s',
		(title, expected) => {
			expect(stripMediaTitle(title)).toBe(expected);
		}
	);

	it('gives the raw and the normalized title the same answer', () => {
		const raw = 'Some_Movie_2019_German_DL_1080p_BluRay_x264-GRP';
		const normalized = 'Some Movie 2019 German DL 1080p BluRay x264-GRP';
		expect(stripMediaTitle(raw)).toBe('2019 German DL 1080p BluRay x264-GRP');
		expect(stripMediaTitle(normalized)).toBe(stripMediaTitle(raw));
	});
});
