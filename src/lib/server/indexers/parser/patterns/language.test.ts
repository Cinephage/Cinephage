import { describe, expect, it } from 'vitest';
import { extractAudioLanguages, extractLanguages, stripSubtitleClauses } from './language';
import { parseRelease } from '../ReleaseParser';

/**
 * Real titles, because the distinction only matters where releases actually
 * mix audio and subtitle groups: a RuTracker line like
 * `Dub + MVO + Sub Rus, Eng, Zho + Original Zho` carries Russian/Chinese audio
 * and an English subtitle, and the English tag used to count as audio.
 */
describe('stripSubtitleClauses', () => {
	it('drops a subtitle group but keeps the audio groups around it', () => {
		const title =
			'Bu feng zhui ying / The Shadow\u2019s Edge (Larry Yang) [2025, BDRip 1080p] Dub + MVO + VO + Sub Rus, Eng, Zho + Original Zho';
		expect(stripSubtitleClauses(title)).toBe(
			'Bu feng zhui ying / The Shadow\u2019s Edge (Larry Yang) [2025, BDRip 1080p] Dub + MVO + VO + Original Zho'
		);
	});

	it('drops an inline subtitle marker and what follows it', () => {
		expect(stripSubtitleClauses('Movie.2026.Sub.Eng.1080p')).toBe('Movie.2026');
	});

	it('leaves titles without a subtitle clause untouched', () => {
		const title = 'The Shadow\u2019s Edge 2025 iTA-CHi Bluray 2160p HEVC HDR x265-CYBER';
		expect(stripSubtitleClauses(title)).toBe(title);
	});

	it('does not treat a word merely starting with "sub" as a marker', () => {
		const title = 'The Substitute (1996) 1080p BluRay x264';
		expect(stripSubtitleClauses(title)).toBe(title);
	});

	it.each([
		['Show.S01E02.German.Subbed.1080p.WEB', 'Show.S01E02. 1080p.WEB'],
		['Show.S01E02.Ger.Eng.Sub.AAC.1080p.WEB', 'Show.S01E02.Ger.'],
		['Show.S01E02.Ger-Eng-Sub.AAC.1080p.WEB', 'Show.S01E02.'],
		['[Group] Show - 01 [1080p][Eng-Subs]', '[Group] Show - 01 [1080p][-Subs]'],
		['[Group] Show - 01 [1080p][MultiSub]', '[Group] Show - 01 [1080p][]'],
		['Show.S01E02.German.DL.Eng.Subs.1080p.WEB', 'Show.S01E02.German.DL.']
	])('drops the language tags in front of a subtitle marker: %s', (title, expected) => {
		expect(stripSubtitleClauses(title)).toBe(expected);
	});

	it('keeps the tag in front of a marker that heads its own list', () => {
		expect(stripSubtitleClauses('Show S01 1080p JPN SUB ITA ENG x264')).toBe('Show S01 1080p JPN');
	});
});

describe('extractAudioLanguages', () => {
	it('ignores subtitle-only language tags', () => {
		const title =
			'Bu feng zhui ying / The Shadow\u2019s Edge (Larry Yang) [2025, BDRip 1080p] Dub + MVO + VO + Sub Rus, Eng, Zho + Original Zho';
		expect(extractAudioLanguages(title).languages).not.toContain('en');
		expect(extractAudioLanguages(title).languages).toContain('orig');
	});

	it('sees subtitle tags while the raw extractor still reports them', () => {
		const title = 'Movie.2026.Sub.Eng.1080p.WEB-DL';
		expect(extractLanguages(title).languages).toContain('en');
		expect(extractAudioLanguages(title).languages).toEqual([]);
	});

	it('keeps audio language tags intact', () => {
		expect(extractAudioLanguages('Movie.2026.GERMAN.DL.1080p').languages).toContain('de');
		expect(extractAudioLanguages('Movie.2026.MULTi.1080p').languages).toContain('multi');
		expect(
			extractAudioLanguages('The Shadow\u2019s Edge 2025 iTA-CHi Bluray 2160p').languages
		).toEqual(['it', 'zh']);
	});

	it.each([
		['Film.2024.TRUEFRENCH.1080p.BluRay.x264-GROUP', ['fr']],
		['Film.2024.FRENCH.1080p.WEB.x264-GROUP', ['fr']],
		['Film.2024.VF.1080p.WEB.x264-GROUP', ['fr']],
		['Film.2024.VFQ.1080p.WEB.x264-GROUP', ['fr']],
		['Film.2024.VFI.1080p.WEB.x264-GROUP', ['fr']],
		['Film.2024.VOF.1080p.WEB.x264-GROUP', ['fr']],
		['Film.2024.MULTi.VFF.1080p.WEB.x264-GROUP', ['multi', 'fr']],
		['Film.2024.MULTi.VF2.1080p.WEB.x264-GROUP', ['multi', 'fr']]
	])('reads the French dub of %s', (title, expected) => {
		expect(extractAudioLanguages(title).languages).toEqual(expected);
	});

	it.each([
		'Film.2024.VOSTFR.1080p.WEB.x264-GROUP',
		'Film 2024 VOST FR 1080p WEB x264-GROUP',
		'Film.2024.VOSTA.1080p.WEB.x264-GROUP',
		'Film.2024.SUBFRENCH.1080p.WEB.x264-GROUP'
	])('reads %s as the original audio, not as a French dub', (title) => {
		expect(extractAudioLanguages(title).languages).toEqual(['orig']);
	});

	it('does not find a French dub inside other words', () => {
		expect(extractAudioLanguages('VFW.2019.1080p.BluRay.x264-GROUP').languages).toEqual([]);
	});
});

/**
 * A word of the film or series name is not a language tag: "The Italian Job"
 * is not an Italian release. Every row is checked through both entry points,
 * the raw-title extractor (grab gate, arr push gate, search ranking) and the
 * parser (`parsed.languages`: custom formats, queue rows, naming), because the
 * two must never disagree.
 */
describe('audio-language evidence outside the media title', () => {
	const evidence = (title: string) => ({
		direct: extractAudioLanguages(title).languages,
		parsed: parseRelease(title).languages
	});

	it.each([
		// Language words that belong to the name, untagged release
		['The.Italian.Job.2003.1080p.BluRay.x264-GRP', []],
		['The.English.Patient.1996.1080p.BluRay.x264-GRP', []],
		['The.French.Dispatch.2021.1080p.WEB.H264-GRP', []],
		['Some Swedish Movie (2024) [1080p] [BluRay]', []],
		['Some Italian Film (Some Director) [2019, BDRip 1080p] Dub + Original Eng', ['orig', 'en']],
		// Three-letter codes that are also ordinary words
		['The.Rum.Diary.2011.1080p.BluRay.x264-GRP', []],
		['La.Vie.en.Rose.2007.1080p.BluRay.x264-GRP', []],
		['Dan.in.Real.Life.2007.1080p.BluRay.x264-GRP', []],
		// A title that is nothing but a language word
		['German.2019.1080p.BluRay.x264-GRP', []],
		['Multi.2019.1080p.WEB.H264-GRP', []],
		['Subs/en/Movie.2023.english.srt', []],
		['Sub.Movie.2019.French', []],
		// Series: the name ends at the season/episode marker
		['Russian.Doll.S01E02.1080p.WEB.H264-GRP', []],
		['The.Spanish.Princess.S02.1080p.WEB.H264-GRP', []],
		['[Group] Some Japanese Show - 01 (1080p)', []]
	] as const)('reads no language from the name: %s', (title, expected) => {
		expect(evidence(title)).toEqual({ direct: expected, parsed: expected });
	});

	it.each([
		// A subtitle marker before the year: the whole title is read then
		['[ITA Sub ENG] Il Titolo (2019)', ['it']],
		['[ITA ENG Sub ITA] Il Titolo (2019) 1080p', ['en', 'it']],
		['[AC3 ITA ENG SUB ITA ENG] Il Titolo (2019)', ['en', 'it']],
		['[JPN Sub ITA] Show Name (2019) - 05', ['ja']],
		['[JAP Sub ITA] Show Name S01E05', ['ja']],
		['(ITA AC3 Sub ITA) Il Titolo 2019 BDRip', ['it']],
		['Il Titolo ITA Sub ITA Forced 2019 1080p', ['it']],
		// The same when the part behind the name opens with the marker
		['Il.Titolo.Sub.ITA+ENG.2019', []],
		['Name Subs + Eng (2019)', []],
		// "Dual Lat" in front of the year
		['[DUAL LAT] Name (2019)', ['multi']],
		['Name.Dual.Lat.2019', ['multi']]
	] as const)('reads a title with an early marker: %s', (title, expected) => {
		expect(evidence(title)).toEqual({ direct: expected, parsed: expected });
	});

	it.each([
		// Tags behind the year
		['Some.Movie.2019.German.DL.1080p.BluRay.x264-GRP', ['de']],
		['Some.Movie.2019.MULTi.1080p.BluRay.x264-GRP', ['multi']],
		['Some.Movie.2019.Dual.Audio.1080p.BluRay.x264-GRP', ['multi']],
		['Some.Movie.2019.1080p.BluRay.x264-GRP', []],
		['Some.Movie.2019.1080p.WEB-DL.iTA-ENG.x264-GRP', ['en', 'it']],
		['Some Movie (2019) [1080p] [BluRay] Spanish DDP5.1', ['es']],
		// The name carries a language word AND the release is tagged
		['The.Italian.Job.2003.German.DL.1080p.BluRay.x264-GRP', ['de']],
		['The.Italian.Job.2003.iTALiAN.1080p.BluRay.x264-GRP', ['it']],
		['The.Good.German.2006.GERMAN.720p.HDTV.x264-GRP', ['de']],
		// Tags behind the season/episode marker
		['Some.Show.S01E02.German.DL.1080p.WEB.h264-GRP', ['de']],
		['Some.Show.2019.S01E02.German.DL.1080p.WEB.h264-GRP', ['de']],
		['Russian.Doll.S01.GERMAN.1080p.WEB.H264-GRP', ['de']],
		['Some.Show.S01-S07.ITA.WEBRIP.x264', ['it']],
		['[Group] Some Show - 01 (1080p) [Multi]', ['multi']],
		['[Group] Some Show - 29 (S02E01) (Dual Audio) (WEB 1080p HEVC)', ['multi']],
		// The fan-release slot directly behind a parenthesized year
		['Some Show (2012) de en - S02E05 - Title', ['de', 'en']],
		// Number-titled films: the first year-like token ends the name at the
		// earliest, so a tag is never cut off
		['2001.A.Space.Odyssey.1968.German.DL.1080p.BluRay.x264-GRP', ['de']],
		['Blade.Runner.2049.2017.German.DL.1080p.BluRay.x264-GRP', ['de']],
		['Some.Movie.1982.German.Remastered.2019.1080p.BluRay.x264-GRP', ['de']],
		// A real season marker still ends the name next to a pack marker
		['The.Italian.Show.Complete.Series.S01.German.1080p.WEB.h264-GRP', ['de']]
	] as const)('keeps the tags of the release: %s', (title, expected) => {
		expect(evidence(title)).toEqual({ direct: expected, parsed: expected });
	});

	it.each([
		// No year, no season/episode marker: nothing tells the name from the tags
		['Der.Titel.German.DL.1080p.BluRay.x264-GRP', ['de']],
		['La.Pelicula.Castellano.1080p.WEB-DL.x264-GRP', ['es']],
		['The.Italian.Job.1080p.BluRay.x264-GRP', ['it']],
		// A year behind the quality tokens does not mark the end of the name
		['Der.Titel.German.DL.1080p.BluRay.x264-GRP.2011', ['de']],
		// The earliest quality token counts ("Web"), whatever follows the year
		['The.Italian.Web.2019', ['it']],
		['The.Italian.Web.2019.German.1080p.BluRay.x264-GRP', ['de', 'it']],
		// A whole-series or pack marker does not say where the name ends
		['Some.Show.German.DL.Complete.Series.1080p.WEB.h264-GRP', ['de']],
		['Some.Show.German.Full.Series.1080p.WEB.h264-GRP', ['de']],
		['Some.Show.German.All.Seasons.1080p.WEB.h264-GRP', ['de']],
		['Some.Show.German.Every.Season.1080p.WEB.h264-GRP', ['de']],
		['Some.Show.German.Season.Pack.1080p.WEB.h264-GRP', ['de']],
		['Some.Show.German.Multi.Season.1080p.WEB.h264-GRP', ['multi', 'de']]
	] as const)('reads the whole title when the name has no end marker: %s', (title, expected) => {
		expect(evidence(title)).toEqual({ direct: expected, parsed: expected });
	});

	// Releases also put the tag in front of the year or episode marker. A run of
	// language tags standing directly there is read; the old German style is the
	// best known case.
	it.each([
		['Der.Titel.German.2011.PAL.DVDR-GRP', ['de']],
		['Der.Titel.GERMAN.2011.DVDRip.XviD-GRP', ['de']],
		['Der.Titel.2.German.2011.DVDRip.XviD-GRP', ['de']],
		['Der Titel German (2011) DVDRip XviD-GRP', ['de']],
		['Der.Titel.German.[2011].DVDRip.XviD-GRP', ['de']],
		['Der.Titel.Deutsch.2011.DVDRip.XviD-GRP', ['de']],
		['Der.Titel.German.DL.2019.1080p.BluRay.x264-GRP', ['de']],
		['Der.Titel.German.ML.2019.1080p.WEB.H264-GRP', ['de']],
		['Der.Titel.German.Dubbed.2011.DVDRip.XviD-GRP', ['de']],
		['Der.Titel.German.DL.Dubbed.2011.DVDRip.XviD-GRP', ['de']],
		// Line dubbed and mic dubbed
		['Der.Titel.German.LD.2011.DVDRip.XviD-GRP', ['de']],
		['Der.Titel.German.MD.2011.DVDRip.XviD-GRP', ['de']],
		// Audio format or release word between the tag and the year
		['Der.Titel.German.AC3.2011.DVDRip.XviD-GRP', ['de']],
		['Der.Titel.German.DD51.2011.DVDRip.XviD-GRP', ['de']],
		['Le.Titre.FRENCH.DD5.1.2011.DVDRip.XviD-GRP', ['fr']],
		['Der.Titel.GERMAN.Extended.Cut.2016', ['de']],
		// Whatever the parser's own tables know as a tag, and a few words more
		['Der.Titel.German.REPACK.2011.DVDRip.XviD-GRP', ['de']],
		['Der.Titel.German.PROPER.2011.DVDRip.XviD-GRP', ['de']],
		['Der.Titel.German.INTERNAL.2011.DVDRip.XviD-GRP', ['de']],
		['Der.Titel.German.UNCUT.2011.DVDRip.XviD-GRP', ['de']],
		['Der.Titel.German.UNRATED.2011.DVDRip.XviD-GRP', ['de']],
		['Der.Titel.German.REMASTERED.2011.DVDRip.XviD-GRP', ['de']],
		['Der.Titel.German.THEATRICAL.2011.DVDRip.XviD-GRP', ['de']],
		['Der.Titel.German.Directors.Cut.2011.DVDRip.XviD-GRP', ['de']],
		['Der.Titel.German.Line.Dubbed.2011.DVDRip.XviD-GRP', ['de']],
		['Der.Titel.German.DTS-HD.MA.2011.DVDRip.XviD-GRP', ['de']],
		['Der.Titel.German.TrueHD.2011.DVDRip.XviD-GRP', ['de']],
		['Der.Titel.German.DD+.2011.DVDRip.XviD-GRP', ['de']],
		['Der.Titel.German.DL.DD+51.2011.DVDRip.XviD-GRP', ['de']],
		['Der.Titel.German.AC3.5.1.2011.DVDRip.XviD-GRP', ['de']],
		['Der.Titel.German.DL.PAL.2011.DVDRip.XviD-GRP', ['de']],
		['Der.Titel.German.DVD.2011.DVDRip.XviD-GRP', ['de']],
		['Der.Titel.German.HDR.DL.2011.DVDRip.XviD-GRP', ['de']],
		['Der.Titel.German.IMAX.2011.DVDRip.XviD-GRP', ['de']],
		['Der.Titel.German.HEVC.2011.DVDRip.XviD-GRP', ['de']],
		['Der.Titel.German.10bit.2011.DVDRip.XviD-GRP', ['de']],
		['Der.Titel.German.and.English.2011.DVDRip.XviD-GRP', ['en', 'de']],
		['Der.Titel.German.Theatrical.Cut.2019.1080p.BluRay', ['de']],
		['Der.Titel.German.Criterion.Collection.2019.1080p.BluRay', ['de']],
		['[Dual Audio] Il Titolo (2019)', ['multi']],
		['[DUAL ESP-ENG] El Titulo (2019)', ['multi', 'en', 'es']],
		['[ITA-ENG 5.1] Il Titolo (2019)', ['en', 'it']],
		['[ITA Subs] Il Titolo (2019)', []],
		// The name carries a language word of its own
		['The.Italian.Job.German.2003.DVDRip.XviD-GRP', ['de']],
		// The same shape in every language of the table
		['Le.Titre.FRENCH.2011.1080p.BluRay.x264-GRP', ['fr']],
		['Le.Titre.FRENCH.DUBBED.2011.DVDRip.XviD-GRP', ['fr']],
		['Il.Titolo.iTALiAN.2011.DVDRip.XviD-GRP', ['it']],
		['El.Titulo.SPANISH.2011.DVDRip.XviD-GRP', ['es']],
		['De.Titel.Dutch.2011.1080p.WEB.h264-GRP', ['nl']],
		['Tytul.POLISH.2011.1080p.BluRay.x264-GRP', ['pl']],
		['Titel.SWEDISH.2011.720p.BluRay.x264-GRP', ['sv']],
		['The.Title.ENGLISH.2011.1080p.BluRay.x264-GRP', ['en']],
		['Le.Titre.MULTi.2011.1080p.BluRay.x264-GRP', ['multi']],
		['Titulo.Dual.Audio.2011.1080p.WEB-DL.x264-GRP', ['multi']],
		['Il.Titolo.ITA.ENG.2011.1080p.BluRay.x264-GRP', ['en', 'it']],
		// In front of a season/episode marker
		['Le.Titre.FRENCH.S01E02.720p.HDTV.x264-GRP', ['fr']],
		['Der.Titel.GERMAN.S01E02.720p.HDTV.x264-GRP', ['de']],
		['Der.Titel.German.DL.S01.720p.WEB.x264-GRP', ['de']],
		['Der.Titel.German.1x02.HDTV.x264-GRP', ['de']],
		['Il.Titolo.iTA-ENG.S02.1080p.WEB.x264-GRP', ['en', 'it']],
		['[Group] Some Show [GER] - 01 (1080p)', ['de']],
		// A name that ends in a language word cannot be told from a tag
		['Broken.English.2007.1080p.BluRay.x264-GRP', ['en']]
	] as const)('reads a tag directly in front of the year or episode: %s', (title, expected) => {
		expect(evidence(title)).toEqual({ direct: expected, parsed: expected });
	});

	// Words that no film or series name contains count wherever they stand
	it.each([
		['Le.Titre.TRUEFRENCH.2011.DVDRip.XviD-GRP', ['fr']],
		['Le.Titre.TRUEFRENCH.S01E02.720p.HDTV.x264-GRP', ['fr']],
		['Le.Titre.VFF.Edition.2011.1080p.BluRay.x264-GRP', ['fr']],
		['Le.Titre.VOSTFR.Edition.2011.1080p.BluRay.x264-GRP', ['orig']],
		['Le.Titre.SUBFRENCH.Edition.2011.1080p.BluRay.x264-GRP', ['orig']],
		['Le.Titre.TRUEFRENCH.Edition.2011.DVDRip.XviD-GRP', ['fr']],
		// A bracket that holds nothing but language tags is not part of a name
		['[ITA] Some Film (2019) 1080p BluRay', ['it']],
		['[TRUEFRENCH] Le Titre 2011 DVDRip', ['fr']]
	] as const)('reads a tag that cannot be part of a name: %s', (title, expected) => {
		expect(evidence(title)).toEqual({ direct: expected, parsed: expected });
	});

	it.each([
		// Names that end in the word (the exclusions Radarr has for German)
		['The.Good.German.2006.720p.HDTV.x264-GRP', []],
		['The.German.2019.720p.BluRay.x264-GRP', []],
		['The.Italian.2010.1080p.BluRay.x264-GRP', []],
		['The.English.S01E01.1080p.WEB.H264-GRP', []],
		// The word is not directly in front of the year
		['The.German.Doctor.2013.LIMITED.DVDRip.x264-GRP', []],
		['German.Lancers.2019.720p.BluRay.x264-GRP', []],
		// The run in front of the year is a subtitle tag or list
		['Der.Titel.German.Subbed.2011.DVDRip.XviD-GRP', []],
		['Il.Titolo.SUB.ITA.2011.DVDRip.XviD-GRP', []]
	] as const)('reads no audio language in front of the year: %s', (title, expected) => {
		expect(evidence(title)).toEqual({ direct: expected, parsed: expected });
	});

	it('gives a raw title the answer the parser gives its normalized form', () => {
		// The parser turns "_" into a space before it looks for tags; a caller that
		// only has the raw title must see the same tags.
		const title = 'Some_Movie_2019_German_DL_1080p_BluRay_x264-GRP';
		expect(evidence(title)).toEqual({ direct: ['de'], parsed: ['de'] });
	});

	it('leaves the raw extractor alone (subtitle detection reads the whole title)', () => {
		expect(extractLanguages('The.Italian.Job.2003.1080p.BluRay.x264-GRP').languages).toEqual([
			'it'
		]);
	});
});

/**
 * A language in front of a subtitle marker names the subtitles, not an audio
 * track: "German.Subbed" is the original audio with German subtitles. Checked
 * through the raw-title extractor and the parser, like the table above.
 */
describe('audio-language evidence and subtitle markers', () => {
	const evidence = (title: string) => ({
		direct: extractAudioLanguages(title).languages,
		parsed: parseRelease(title).languages
	});

	it.each([
		['Some.Show.S01E02.German.Subbed.1080p.WEB.h264-GRP', []],
		['Some.Show.S01E02.GERMAN.SUBBED.1080p.WEB.h264-GRP', []],
		['Some.Show.S01E02.German.Subs.1080p.WEB.h264-GRP', []],
		['Some.Show.S01E02.German.Sub.1080p.WEB.h264-GRP', []],
		['Some.Show.S01E02.German.Subtitled.1080p.WEB.h264-GRP', []],
		['Some.Show.S01E02.Eng.Subs.1080p.WEB.h264-GRP', []],
		['Some.Movie.2019.KOREAN.SUBBED.1080p.BluRay.x264-GRP', []],
		['Some.Movie.2019.1080p.WEB.h264.Eng.Sub', []],
		// Several subtitle languages as an explicit list
		['Some.Show.S01E02.Ger-Eng-Sub.AAC.1080p.WEB.H264-GRP', []],
		['Some Movie 2019 [German, English, Subs] 1080p', []],
		['Some Movie 2019 (German-English-Subs) 1080p', []],
		['Some Movie 2019 Ger & Eng Subs 1080p', []],
		// What follows a marker is its list, as before
		['Show.S01E01.1080p.WEB-DL.Multi.Subs.English.French.Spanish', []],
		['Some.Movie.2019.MULTi.SUBS.ENG.FRE.GER.1080p', []],
		['Some Movie 2019 [Multi-Subs: English, French]', []],
		['Some Movie 2019 (Multi Subs - Eng, Fre)', []],
		['Some Movie 2019 1080p Multi-Sub (Eng/Fre/Ger)', []],
		['Some.Movie.2019.Eng.Subs.and.Chinese', []],
		['Some Movie 2019 (MultiSub, Subtitles English)', []],
		['Some.Movie.2019.Eng.Subs.with.French.1080p', []],
		['Some.Movie.2019.German.Subs.incl.French.1080p', []],
		['[Group] Some Show - 01 [1080p][Eng-Subs]', []],
		// "Multi" in front of a marker is a choice of subtitles, not a multi-audio pack
		['Some.Show.S01E02.MULTi.SUBS.1080p.WEB.h264-GRP', []],
		['[Group] Some Show - 01 [1080p][Multi-Subs]', []],
		['[Group] Some Show - 01 [1080p][MultiSub]', []],
		// The marker in front of the language: the list it announces (as before)
		['Some.Movie.2026.Sub.Eng.1080p.WEB-DL', []],
		// Compounds were never read as a language and still are not
		['Some.Show.S01E02.GerSub.1080p.WEB.h264-GRP', []]
	] as const)('reads no audio language from %s', (title, expected) => {
		expect(evidence(title)).toEqual({ direct: expected, parsed: expected });
	});

	it.each([
		// An audio tag next to a subtitle marker for another language
		['Some.Show.S01E02.German.DL.Eng.Subs.1080p.WEB.h264-GRP', ['de']],
		['Some.Show.S01E02.German.Dubbed.Eng.Subbed.1080p.WEB.h264-GRP', ['de']],
		['Some.Show.S01E02.MULTi.Eng.Subs.1080p.WEB.h264-GRP', ['multi']],
		['Some.Show.S01E02.Multi.Subs.German.DL.1080p.WEB.h264-GRP', []],
		['Some Show S01 Eng Fre Multi Subs 720p [H264 mp4]', ['en', 'fr']],
		// Something stands between the tag and the marker: the tag is audio
		['Some Movie (2019) [BDRemux 1080p] [Castellano DD 5.1 Subs]', ['es']],
		['Some.Movie.2019.Hindi.1080p.WEB-DL.AAC.ESub-GRP', ['hi']],
		// "Subbed" only claims what stands in front of it. On its own it flags
		// hardcoded subtitles and says nothing about the tags behind it.
		['Some.Movie.2019.SUBBED.German.DL.1080p.WEB.h264-GRP', ['de']],
		['Some.Movie.2019.Subbed.German.1080p.WEB.h264-GRP', ['de']],
		['Some.Movie.2019.German.Subbed.English.1080p.WEB.h264-GRP', ['en']],
		// The marker heads its own list: the tag in front of it is the audio track
		['Some Show S01 [1080p H265 ITA AAC JPN AC3 SUB ITA ENG] [by someone]', ['it', 'ja']],
		['Some Show S01 1080p JPN SUB ITA', ['ja']],
		// The +/| clauses keep working
		[
			'Some Movie (Some Director) [2025, BDRip 1080p] Dub + MVO + Sub Rus, Eng + Original Eng',
			['orig', 'en']
		],
		['Some Show S01 (2022) WEB-DLRip Ukr/Eng | Sub Ukr/Eng', ['en', 'uk']],
		['Some Show S01 [2010, HDTVRip 720p] Original + rus Sub', ['orig']],
		// No marker at all
		['Some.Show.S01E02.German.DL.1080p.WEB.h264-GRP', ['de']],
		// Only the language directly in front of a marker is certainly a
		// subtitle: a run separated by dots or spaces starts with the audio track
		['Some.Show.S01E02.Ger.Eng.Sub.AAC.1080p.WEB.H264-GRP', ['de']],
		['Some.Movie.2019.KOREAN.ENG.SUBS.1080p.WEB.h264-GRP', ['ko']],
		['Some.Movie.2019.Japanese.Eng.Sub.1080p', ['ja']],
		['Some.Movie.2019.1080p.BluRay.Rus.Ukr.Eng.Subs', ['ru', 'uk']],
		['Some Movie (2019) (Spanish English Subs)', ['es']],
		['Some Movie (2024) (Spanish.Catala.English.Subs) BDRip', ['es']],
		// "&" or "+" between a language and the marker: that language and subtitles
		['Some Movie 2019 [German & Subs]', ['de']],
		// A dash or slash with spaces around it separates, it joins no list
		['Some.Movie.2019.German - Eng Subs', ['de']],
		['Some Movie 2019 [Audio German / Eng Subs]', ['de']],
		['Some.Movie.2019.Dual.German.Subs', ['de']],
		// The French dub tags are never subtitle languages
		['Some.Movie.2019.TRUEFRENCH.Subs', ['fr']],
		['Some.Movie.TRUEFRENCH.SUBBED.2019', ['fr']],
		['Some.Movie.2019.VFF.SUB', ['fr']],
		['Some.Movie.2019.MULTi.VFF.Subs', ['multi', 'fr']]
	] as const)('keeps the audio tags of %s', (title, expected) => {
		expect(evidence(title)).toEqual({ direct: expected, parsed: expected });
	});

	it('leaves the tags visible to the raw extractor (subtitle detection)', () => {
		expect(extractLanguages('Some.Show.S01E02.German.Subbed.1080p.WEB.h264-GRP').languages).toEqual(
			['de']
		);
		expect(extractLanguages('Some.Show.S01E02.MULTi.SUBS.1080p.WEB.h264-GRP').languages).toEqual([
			'multi'
		]);
		expect(extractLanguages('[Group] Some Show - 01 [1080p][Eng-Subs]').languages).toEqual(['en']);
	});
});

/**
 * What the rules above knowingly get wrong. Pinned so that a change of any of
 * them is a decision and not an accident.
 */
describe('audio-language evidence: known limits', () => {
	it.each([
		// A title part is not a release tag, so the language stays a title word
		['Der.Titel.German.Part.2.2011.DVDRip', []],
		['Der.Titel.German.DL.Teil.2.2011.DVDRip', []],
		// Behind "The" or "Good", and as the first word, it stays a name
		['Der.Titel.Of.The.German.DL.2019', []],
		['German.DL.2019.1080p.BluRay.x264-GRP', []],
		// A scene word that no table knows
		['Der.Titel.German.Gekuerzt.2011.DVDRip', []],
		// The language directly in front of a marker is read as a subtitle
		['Some.Movie.2019.German.Sub.DL.1080p.WEB-GRP', []],
		['Some.Movie.2019.KOREAN.SUBBED.1080p.WEB-GRP', []],
		// A name is still read as a tag without a year or episode marker, with a
		// quality token in front of it, and in an episode title
		['The.Italian.Job.1080p.BluRay.x264-GRP', ['it']],
		['The.Italian.Job.1080p.BluRay.2003.x264-GRP', ['it']],
		['Some.Show.S01E02.The.French.Connection.1080p.WEB-GRP', ['fr']]
	] as const)('%s', (title, expected) => {
		expect(extractAudioLanguages(title).languages).toEqual(expected);
	});
});
