/** A comma in a channel name must not split the EXTINF title media servers read. */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { callHandlerRaw } from '../../../../test/api-helper';

const lineup = vi.hoisted(() => ({ items: [] as unknown[] }));

vi.mock('#lib/server/livetv/lineup/ChannelLineupService.js', () => ({
	channelLineupService: { getLineup: async () => lineup.items }
}));

vi.mock('#lib/server/livetv/export-urls.js', () => ({
	getLiveTvExportBaseUrl: async () => 'http://192.168.11.104:3000',
	liveTvExportUrl: (base: string, path: string, apiKey?: string | null) => {
		const url = new URL(path, base);
		if (apiKey) url.searchParams.set('api_key', apiKey);
		return url.href;
	}
}));

import { GET } from './+server';

beforeEach(() => {
	lineup.items = [];
});

describe('GET /api/livetv/playlist.m3u', () => {
	it('flattens a comma in the display name so the EXTINF title stays whole', async () => {
		lineup.items = [
			{
				id: 'lineup-1',
				epgId: 'waow',
				displayName: 'WAOW Wausau, WI',
				displayLogo: '',
				channelNumber: 3,
				position: 1,
				channel: { number: '3' },
				category: { name: 'Local' }
			}
		];

		const { status, response } = await callHandlerRaw(GET, 'GET', undefined, {
			url: 'http://localhost/api/livetv/playlist.m3u'
		});
		expect(status).toBe(200);
		const lines = (await response.text()).split('\n');
		const extinf = lines[1] ?? '';
		expect(extinf).toContain('tvg-name="WAOW Wausau, WI"');
		expect(extinf.slice(extinf.lastIndexOf(',') + 1)).toBe('WAOW Wausau WI');
		expect(lines[2]).toBe('http://192.168.11.104:3000/api/livetv/stream/lineup-1.ts');
	});
});
