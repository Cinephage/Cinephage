import { describe, expect, it } from 'vitest';

import { parseSubtitleRows } from './YIFYSubtitlesProvider';

/**
 * Rows copied from yifysubtitles.ch/movie-imdb/tt1375666: the release names
 * live in the anchor after a muted "subtitle" label, separated by <br />, and a
 * hearing-impaired row carries a span with the "hearing impaired" title.
 */
const page = `
<table class="other-subs">
	<tbody>
		<tr data-id="392191">
			<td class="rating-cell"><span class="label label-success">22</span></td>
			<td class="flag-cell"><span class="flag flag-"></span><span class="sub-lang">English</span></td>
			<td>
				<a href="/subtitles/inception-2010-english-yify-392191"><span class="text-muted">subtitle</span> Inception.2010.BluRay.720p.x264.YIFY<br />
Inception.2010.BluRay.1080p.x264.YIFY<br />
Inception.2010.720p.BluRay.x264-CROSSBOW</a>
			</td>
			<td class="other-cell"><span class="hi-subtitle" title="hearing impaired"></span></td>
			<td class="uploader-cell"><a href="/user/Ivandrofly">Ivandrofly</a></td>
		</tr>
		<tr data-id="392136">
			<td class="rating-cell"><span class="label label-success">9</span></td>
			<td class="flag-cell"><span class="flag flag-"></span><span class="sub-lang">English</span></td>
			<td>
				<a href="/subtitles/inception-2010-english-yify-392136"><span class="text-muted">subtitle</span> Inception.720p.BluRay.x264-REFiNED<br />
Inception.2010.720p.x264</a>
			</td>
			<td class="other-cell"></td>
			<td class="uploader-cell"><a href="/user/someone">someone</a></td>
		</tr>
		<tr data-id="392064">
			<td class="rating-cell"><span class="label">3</span></td>
			<td class="flag-cell"><span class="flag flag-"></span><span class="sub-lang">Arabic</span></td>
			<td><a href="/subtitles/inception-2010-arabic-yify-392064">subtitle Inception.2010.720p.BluRay</a></td>
			<td class="other-cell"></td>
			<td class="uploader-cell"><a href="/user/other">other</a></td>
		</tr>
	</tbody>
</table>`;

describe('parseSubtitleRows', () => {
	it('keeps the first release name of a row and drops the rest of the list', () => {
		const rows = parseSubtitleRows(page, ['en']);

		expect(rows).toHaveLength(2);
		expect(rows[0].releaseName).toBe('Inception.2010.BluRay.720p.x264.YIFY');
		expect(rows[1].releaseName).toBe('Inception.720p.BluRay.x264-REFiNED');
		// A release name never spans lines: it is matched and displayed as one.
		expect(rows.every((row) => !(row.releaseName ?? '').includes('\n'))).toBe(true);
	});

	it('flags only the row the site marks hearing impaired', () => {
		const rows = parseSubtitleRows(page, ['en']);

		expect(rows[0].isHi).toBe(true);
		expect(rows[1].isHi).toBe(false);
	});

	it('keeps the download path, rating and uploader of each row', () => {
		const rows = parseSubtitleRows(page, ['en']);

		expect(rows[0]).toMatchObject({
			language: 'en',
			downloadUrl: '/subtitles/inception-2010-english-yify-392191',
			rating: 22,
			uploader: 'Ivandrofly'
		});
	});

	it('skips rows in a language that was not asked for', () => {
		expect(parseSubtitleRows(page, ['en']).some((row) => row.language === 'ar')).toBe(false);
		expect(parseSubtitleRows(page, ['ar'])).toHaveLength(1);
	});
});
