import { describe, expect, it } from 'vitest';
import { parseM3u } from './m3u-playlist';

const parse = (...lines: string[]) => parseM3u(['#EXTM3U', ...lines].join('\r\n')).entries;

describe('parseM3u', () => {
	it('reads names and attributes that hold commas', () => {
		const [quoted, plain, stray] = parse(
			'#EXTINF:-1 tvg-id="cnn" tvg-name="CNN, US" group-title="News, Sport",CNN, International',
			'http://example.com/1.m3u8',
			'#EXTINF:-1,Plain',
			'http://example.com/2.m3u8',
			'#EXTINF:-1 tvg-id="odd,Stray "quote"',
			'http://example.com/3.m3u8'
		);
		expect(quoted).toMatchObject({
			tvgId: 'cnn',
			tvgName: 'CNN, US',
			groupTitle: 'News, Sport',
			name: 'CNN, International'
		});
		expect(plain).toMatchObject({ name: 'Plain', number: null });
		expect(stray.name).toBe('Stray "quote"');
	});

	it('reads channel numbers', () => {
		const numbers = parse(
			'#EXTINF:-1 tvg-chno="12",A',
			'http://example.com/1',
			'#EXTINF:-1 channel-number="7",B',
			'http://example.com/2',
			'#EXTINF:-1 tvg-chno="",C',
			'http://example.com/3'
		).map((entry) => entry.number);
		expect(numbers).toEqual(['12', '7', null]);
	});

	it('takes the group from #EXTGRP when the channel has none', () => {
		const groups = parse(
			'#EXTINF:-1,A',
			'#EXTGRP:Movies',
			'http://example.com/1',
			'#EXTINF:-1 group-title="Kids",B',
			'#EXTGRP:Movies',
			'http://example.com/2',
			'#EXTINF:-1,C',
			'http://example.com/3'
		).map((entry) => entry.groupTitle);
		expect(groups).toEqual(['Movies', 'Kids', undefined]);
	});

	it('reads the headers a channel wants, for that channel only', () => {
		const [vlc, kodi, none] = parse(
			'#EXTINF:-1,A',
			'#EXTVLCOPT:http-user-agent=Player/1.0 (TV)',
			'#EXTVLCOPT:http-referrer=https://site.example/',
			'#EXTVLCOPT:network-caching=1000',
			'http://example.com/1.m3u8',
			'#EXTINF:-1,B',
			'http://example.com/2.m3u8|User-Agent=Player%2F2.0&Referer=https://b.example/',
			'#EXTINF:-1,C',
			'http://example.com/3.m3u8'
		);
		expect(vlc.headers).toEqual({
			'User-Agent': 'Player/1.0 (TV)',
			Referer: 'https://site.example/'
		});
		expect(kodi).toMatchObject({
			url: 'http://example.com/2.m3u8',
			headers: { 'User-Agent': 'Player/2.0', Referer: 'https://b.example/' }
		});
		expect(none.headers).toBeUndefined();
	});

	it('leaves out header values a request cannot carry', () => {
		const [entry] = parse(
			'#EXTINF:-1,A',
			'#EXTVLCOPT:http-user-agent=Télé',
			'http://example.com/1'
		);
		expect(entry.headers).toBeUndefined();
	});

	it('names a channel after its tvg-name when the line has no name', () => {
		const [entry] = parse('#EXTINF:-1 tvg-name="Arte",', 'http://example.com/1');
		expect(entry.name).toBe('Arte');
	});
});
