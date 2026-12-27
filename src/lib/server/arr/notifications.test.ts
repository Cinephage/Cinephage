import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createTestDb, type TestDatabase } from '../../../test/db-helper.js';
import { arrNotificationConfigs } from '#lib/server/db/schema.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	},
	initializeDatabase: vi.fn().mockResolvedValue(undefined)
}));

const { createNotification, notifyMovieDownload, notifySeriesDownload } =
	await import('./notifications.js');

const fetchMock = vi.fn();

function hook(name: string, flags: { onDownload?: boolean; onUpgrade?: boolean }) {
	return {
		name,
		implementation: 'Webhook',
		...flags,
		fields: [{ name: 'url', value: `http://hooks.test/${name}` }]
	};
}

function calledUrls(): string[] {
	return fetchMock.mock.calls.map(([url]) => String(url)).sort();
}

function payloads(): Array<Record<string, unknown>> {
	return fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init.body)));
}

beforeEach(() => {
	testDb.db.delete(arrNotificationConfigs).run();
	fetchMock.mockReset().mockResolvedValue(new Response(null, { status: 200 }));
	vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('arr-compat import notifications', () => {
	beforeEach(async () => {
		for (const app of ['radarr', 'sonarr'] as const) {
			await createNotification(app, hook(`${app}-import`, { onDownload: true }));
			await createNotification(app, hook(`${app}-upgrade`, { onUpgrade: true }));
			await createNotification(app, hook(`${app}-both`, { onDownload: true, onUpgrade: true }));
		}
	});

	it('sends a first movie import only to On Import connections', async () => {
		await notifyMovieDownload({ title: 'Anchorman 2', tmdbId: 109443 });
		expect(calledUrls()).toEqual([
			'http://hooks.test/radarr-both',
			'http://hooks.test/radarr-import'
		]);
		expect(payloads().every((p) => p.eventType === 'Download' && p.isUpgrade === false)).toBe(true);
	});

	it('sends a movie upgrade only to On Upgrade connections, flagged isUpgrade', async () => {
		await notifyMovieDownload({ title: 'Anchorman 2', tmdbId: 109443 }, true);
		expect(calledUrls()).toEqual([
			'http://hooks.test/radarr-both',
			'http://hooks.test/radarr-upgrade'
		]);
		expect(payloads().every((p) => p.isUpgrade === true)).toBe(true);
	});

	it('sends the air date of an episode as a full timestamp', async () => {
		const episode = { episodeNumber: 1, seasonNumber: 1, title: 'Pilot', overview: null };
		const file = { id: 7, relativePath: 'S01E01.mkv', quality: '1080p', size: 1 };
		await notifySeriesDownload(
			{ title: 'Show', tvdbId: 1 },
			[{ ...episode, airDate: '2020-01-01' }],
			file
		);
		expect(payloads()[0].episodes).toMatchObject([{ airDateUtc: '2020-01-01T00:00:00.000Z' }]);
	});

	it('splits episode imports and upgrades the same way', async () => {
		const series = { title: 'Show', tvdbId: 1 };
		const episodes = [
			{ episodeNumber: 1, seasonNumber: 1, title: 'Pilot', overview: null, airDate: null }
		];
		const file = { id: 7, relativePath: 'S01E01.mkv', quality: '1080p', size: 1 };

		await notifySeriesDownload(series, episodes, file);
		expect(calledUrls()).toEqual([
			'http://hooks.test/sonarr-both',
			'http://hooks.test/sonarr-import'
		]);

		fetchMock.mockClear();
		await notifySeriesDownload(series, episodes, file, true);
		expect(calledUrls()).toEqual([
			'http://hooks.test/sonarr-both',
			'http://hooks.test/sonarr-upgrade'
		]);
		expect(payloads().every((p) => p.isUpgrade === true)).toBe(true);
	});
});
