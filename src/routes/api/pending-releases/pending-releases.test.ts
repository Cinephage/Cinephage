import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../../test/api-helper';
import { createTestDb, destroyTestDb } from '../../../test/db-helper';
import { blocklist, movies, pendingReleases, series } from '#lib/server/db/schema.js';
import type { GrabRequest } from '#lib/server/downloads/grab-types.js';

const testDb = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	},
	initializeDatabase: vi.fn().mockResolvedValue(undefined)
}));

const grab = vi.fn();
vi.mock('#lib/server/downloads/GrabService.js', () => ({ grabService: { grab } }));

const { GET } = await import('./+server');
const { DELETE } = await import('./[id]/+server');
const { POST } = await import('./[id]/grab/+server');

const inHours = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();

function hold(id: string, values: Partial<typeof pendingReleases.$inferInsert>) {
	testDb.db
		.insert(pendingReleases)
		.values({
			id,
			title: id,
			score: 10,
			protocol: 'torrent',
			infoHash: `hash-${id}`,
			downloadUrl: 'https://tracker.example/dl?passkey=secret',
			addedAt: inHours(-1),
			processAt: inHours(5),
			...values
		})
		.run();
}

const statuses = () =>
	Object.fromEntries(
		testDb.db
			.select()
			.from(pendingReleases)
			.all()
			.map((row) => [row.id, row.status])
	);
const blocked = () => testDb.db.select().from(blocklist).all();

afterAll(() => destroyTestDb(testDb));

beforeEach(() => {
	testDb.sqlite.exec(
		'DELETE FROM pending_releases; DELETE FROM blocklist; DELETE FROM movies; DELETE FROM series;'
	);
	testDb.db.insert(movies).values({ id: 'film', tmdbId: 1, title: 'Film', path: 'Film' }).run();
	testDb.db.insert(series).values({ id: 'show', tmdbId: 2, title: 'Show', path: 'Show' }).run();
	grab
		.mockReset()
		.mockResolvedValue({ success: true, decision: { accepted: true, reason: 'Accepted' } });
});

describe('GET /api/pending-releases', () => {
	const list = async (query = '') => {
		const { data } = await api.get(GET, {
			auth: 'admin',
			url: `http://localhost/api/pending-releases${query}`
		});
		return (data as { releases: { id: string; mediaTitle: string }[] }).releases;
	};

	it('lists what still waits, the first one due first', async () => {
		hold('later', { movieId: 'film' });
		hold('sooner', { seriesId: 'show', processAt: inHours(1) });
		hold('done', { movieId: 'film', status: 'grabbed' });

		expect((await list()).map(({ id, mediaTitle }) => [id, mediaTitle])).toEqual([
			['sooner', 'Show'],
			['later', 'Film']
		]);
		expect((await list('?movieId=film')).map(({ id }) => id)).toEqual(['later']);
		expect((await list('?seriesId=show')).map(({ id }) => id)).toEqual(['sooner']);
	});

	it('does not give away download links', async () => {
		hold('one', { movieId: 'film' });
		expect(JSON.stringify(await list())).not.toContain('secret');
	});

	it('is for admins', async () => {
		expect((await api.get(GET, { auth: 'user' })).status).toBe(403);
	});
});

describe('POST /api/pending-releases/:id/grab', () => {
	const grabNow = (id: string) => api.post(POST, undefined, { params: { id } });

	it('grabs the release that was picked and settles the others', async () => {
		hold('picked', { movieId: 'film', score: 10, grabReason: 'missing' });
		hold('better', { movieId: 'film', score: 90 });

		expect((await grabNow('picked')).status).toBe(200);

		const request = grab.mock.calls[0][0] as GrabRequest;
		expect(grab).toHaveBeenCalledOnce();
		expect(request.release.title).toBe('picked');
		expect(request.options).toMatchObject({
			skipDelay: true,
			force: false,
			isAutomatic: true,
			grabReason: 'missing'
		});
		expect(statuses()).toEqual({ picked: 'grabbed', better: 'superseded' });
	});

	it('leaves a release that is turned down waiting, and says why', async () => {
		hold('one', { movieId: 'film' });
		grab.mockResolvedValue({
			success: false,
			decision: { accepted: false, reason: 'Not an upgrade' }
		});

		const { status, data } = await grabNow('one');

		expect(status).toBe(422);
		expect(data).toMatchObject({ success: false, error: 'Not an upgrade' });
		expect(statuses()).toEqual({ one: 'pending' });
	});

	it('neither drops nor blocks a release whose download fails', async () => {
		hold('one', { movieId: 'film' });
		grab.mockResolvedValue({
			success: false,
			decision: { accepted: true, reason: 'Accepted' },
			error: 'Client is offline'
		});

		expect((await grabNow('one')).status).toBe(500);
		expect(statuses()).toEqual({ one: 'pending' });
		expect(blocked()).toEqual([]);
	});

	it('does not grab what no longer waits', async () => {
		hold('one', { movieId: 'film', status: 'superseded' });
		expect((await grabNow('one')).status).toBe(404);
		expect((await grabNow('unknown')).status).toBe(404);
		expect(grab).not.toHaveBeenCalled();
	});

	it('is for admins', async () => {
		hold('one', { movieId: 'film' });
		const { status } = await api.post(POST, undefined, { params: { id: 'one' }, auth: 'user' });
		expect(status).toBe(403);
		expect(grab).not.toHaveBeenCalled();
	});
});

describe('DELETE /api/pending-releases/:id', () => {
	const remove = (id: string, query = '') =>
		api.delete(DELETE, undefined, {
			url: `http://localhost/api/pending-releases/${id}${query}`,
			params: { id }
		});

	it('stops holding the release without blocking it', async () => {
		hold('one', { movieId: 'film' });
		expect((await remove('one')).status).toBe(200);
		expect(statuses()).toEqual({ one: 'expired' });
		expect(blocked()).toEqual([]);
	});

	it('blocks it for good when asked to', async () => {
		hold('one', { movieId: 'film' });
		await remove('one', '?blocklist=true');
		expect(blocked()).toMatchObject([
			{ title: 'one', movieId: 'film', infoHash: 'hash-one', reason: 'manual', expiresAt: null }
		]);
	});

	it('answers 404 for one that no longer waits', async () => {
		hold('one', { movieId: 'film', status: 'grabbed' });
		expect((await remove('one', '?blocklist=true')).status).toBe(404);
		expect(blocked()).toEqual([]);
	});
});
