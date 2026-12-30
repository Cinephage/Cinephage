import { describe, expect, it } from 'vitest';
import { isHdr10, TO_QSV, VAAPI_TONEMAP, vaapiBitrate, vaapiFilters } from './vaapi.js';

const UPLOAD = 'format=nv12|p010le|vaapi,hwupload';

describe('vaapiFilters', () => {
	it('scales on the card and hands over 8-bit pictures', () => {
		expect(
			vaapiFilters({ scale: { width: 1280, height: 720 }, tonemap: null, download: false })
		).toEqual([UPLOAD, 'scale_vaapi=w=1280:h=720:format=nv12']);
		expect(vaapiFilters({ scale: null, tonemap: null, download: true })).toEqual([
			UPLOAD,
			'scale_vaapi=format=nv12',
			'hwdownload',
			'format=nv12'
		]);
	});

	it('makes an HDR picture smaller before it is converted', () => {
		const scale = { width: 1920, height: 1080 };
		expect(vaapiFilters({ scale, tonemap: 'card', download: false })).toEqual([
			UPLOAD,
			'scale_vaapi=w=1920:h=1080:format=p010',
			VAAPI_TONEMAP
		]);
		const software = ['hwdownload', 'format=p010le', 'tonemap=hable'];
		const tonemap = { software: 'tonemap=hable' };
		expect(vaapiFilters({ scale, tonemap, download: false }).slice(2)).toEqual([
			...software,
			'format=nv12',
			'hwupload'
		]);
		expect(vaapiFilters({ scale, tonemap, download: true }).slice(2)).toEqual(software);
		expect(vaapiFilters({ scale, tonemap, download: false, qsv: true }).slice(-2)).toEqual([
			'hwupload',
			TO_QSV
		]);
	});
});

describe('vaapiBitrate', () => {
	it('follows the size of the picture, within the cap', () => {
		expect(vaapiBitrate({ width: 1920, height: 1080 }, 24, 'balanced')).toEqual({
			target: 9_953_280,
			max: 19_906_560
		});
		expect(vaapiBitrate({ width: 1920, height: 1080 }, 24, 'high', 4_000_000)).toEqual({
			target: 4_000_000,
			max: 4_000_000
		});
		expect(vaapiBitrate({ width: 320, height: 180 }, 24, 'balanced').target).toBe(1_500_000);
	});
});

describe('isHdr10', () => {
	it('leaves out what a driver refuses or converts with the wrong colours', () => {
		for (const hdr of ['HDR10', 'HDR10+', 'Dolby Vision HDR10']) {
			expect(isHdr10(hdr), hdr).toBe(true);
		}
		for (const hdr of ['PQ10', 'HLG', 'Dolby Vision', 'Dolby Vision HLG', undefined]) {
			expect(isHdr10(hdr), hdr).toBe(false);
		}
	});
});
