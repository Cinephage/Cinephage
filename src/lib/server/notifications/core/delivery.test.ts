/**
 * Delivery fan-out: event filtering, per-connection isolation, the delivery
 * log and the failure backoff. Agents run for real against a loopback HTTP
 * server, so the whole path (registry -> provider -> fetch -> DB) is
 * exercised instead of a stubbed transport.
 */

import { describe, it, expect, afterAll, beforeAll, beforeEach, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { eq } from 'drizzle-orm';
import {
	createTestDb,
	destroyTestDb,
	clearTestDb,
	type TestDatabase
} from '../../../../test/db-helper';
import { createTestUser } from '../../../../test/fixtures/auth.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	}
}));

vi.mock('#lib/logging/index.js', () => {
	const logger = {
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		debug: vi.fn(),
		child: vi.fn().mockReturnThis(),
		fatal: vi.fn(),
		trace: vi.fn()
	};
	return { createChildLogger: () => logger, logger };
});

const { NotificationDeliveryService } = await import('./delivery.js');
const { NotificationConnectionStore } = await import('./connections.js');
const { notificationDeliveries, user } = await import('#lib/server/db/schema.js');

const store = new NotificationConnectionStore();
const received: Array<{ path: string; body: Record<string, unknown> }> = [];
let server: Server;
let baseUrl = '';

beforeAll(async () => {
	process.env.BETTER_AUTH_SECRET =
		process.env.BETTER_AUTH_SECRET || 'test-secret-for-notifications';
	server = createServer((request, response) => {
		let body = '';
		request.on('data', (chunk) => (body += chunk));
		request.on('end', () => {
			const json = request.headers['content-type'] === 'application/json';
			received.push({ path: request.url ?? '', body: json && body ? JSON.parse(body) : {} });
			response.statusCode = 200;
			response.end('ok');
		});
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
	baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
	await new Promise<void>((resolve) => server.close(() => resolve()));
	destroyTestDb(testDb);
});

beforeEach(() => {
	received.length = 0;
	clearTestDb(testDb);
});

async function deliveriesFor(connectionId: string) {
	return testDb.db
		.select()
		.from(notificationDeliveries)
		.where(eq(notificationDeliveries.connectionId, connectionId));
}

describe('NotificationDeliveryService.publish', () => {
	it('delivers only to connections subscribed to the event', async () => {
		const delivery = new NotificationDeliveryService();
		const importer = await store.create({
			name: 'Importer only',
			provider: 'webhook',
			events: ['import'],
			config: { url: `${baseUrl}/import` }
		});
		const grabber = await store.create({
			name: 'Grab only',
			provider: 'webhook',
			events: ['grab'],
			config: { url: `${baseUrl}/grab` }
		});

		await delivery.publish('import', {
			event: 'import',
			media: { type: 'movie', title: 'Arrival', year: 2016 }
		});

		expect(received).toHaveLength(1);
		expect(received[0].path).toBe('/import');
		expect(received[0].body.event).toBe('import');
		expect(received[0].body.title).toBe('Imported: Arrival (2016)');
		expect(await deliveriesFor(importer.id)).toHaveLength(1);
		expect(await deliveriesFor(grabber.id)).toHaveLength(0);
	});

	it('treats the wildcard subscription as every event', async () => {
		const delivery = new NotificationDeliveryService();
		const all = await store.create({
			name: 'Everything',
			provider: 'webhook',
			events: ['*'],
			config: { url: `${baseUrl}/all` }
		});

		await delivery.publish('grab', { event: 'grab', releaseName: 'Some.Release.1080p' });

		expect(received).toHaveLength(1);
		expect(await deliveriesFor(all.id)).toHaveLength(1);
	});

	it('skips disabled connections and disabled events', async () => {
		const delivery = new NotificationDeliveryService();
		const disabled = await store.create({
			name: 'Off',
			provider: 'webhook',
			enabled: false,
			events: ['*'],
			config: { url: `${baseUrl}/off` }
		});

		await delivery.publish('import', { event: 'import', media: { type: 'movie', title: 'X' } });

		expect(received).toHaveLength(0);
		expect(await deliveriesFor(disabled.id)).toHaveLength(0);
	});

	it('never lets one failing connection block another', async () => {
		const delivery = new NotificationDeliveryService();
		const broken = await store.create({
			name: 'Broken',
			provider: 'webhook',
			events: ['import'],
			config: { url: 'http://127.0.0.1:1/dead' }
		});
		const working = await store.create({
			name: 'Working',
			provider: 'webhook',
			events: ['import'],
			config: { url: `${baseUrl}/ok` }
		});

		await delivery.publish('import', { event: 'import', media: { type: 'movie', title: 'X' } });

		expect(received.map((entry) => entry.path)).toEqual(['/ok']);
		const failed = await deliveriesFor(broken.id);
		const succeeded = await deliveriesFor(working.id);
		expect(failed).toHaveLength(1);
		expect(failed[0].ok).toBe(false);
		expect(succeeded[0].ok).toBe(true);

		const failedConnection = await store.get(broken.id);
		expect(failedConnection?.consecutiveFailures).toBe(1);
		expect(failedConnection?.disabledUntil).not.toBeNull();
	});

	it('backs off instead of hammering a dead endpoint', async () => {
		const delivery = new NotificationDeliveryService();
		const broken = await store.create({
			name: 'Broken',
			provider: 'webhook',
			events: ['import'],
			config: { url: 'http://127.0.0.1:1/dead' }
		});

		await delivery.publish('import', { event: 'import', media: { type: 'movie', title: 'X' } });
		await delivery.publish('import', { event: 'import', media: { type: 'movie', title: 'X' } });

		expect(await deliveriesFor(broken.id)).toHaveLength(1);
	});

	it('resets the failure state after a successful test', async () => {
		const delivery = new NotificationDeliveryService();
		const connection = await store.create({
			name: 'Flaky',
			provider: 'webhook',
			events: ['import'],
			config: { url: 'http://127.0.0.1:1/dead' }
		});

		await delivery.publish('import', { event: 'import', media: { type: 'movie', title: 'X' } });
		expect((await store.get(connection.id))?.consecutiveFailures).toBe(1);

		await store.update(connection.id, { config: { url: `${baseUrl}/fixed` } });
		const result = await delivery.test(connection.id);

		expect(result.ok).toBe(true);
		const healed = await store.get(connection.id);
		expect(healed?.consecutiveFailures).toBe(0);
		expect(healed?.disabledUntil).toBeNull();
	});
});

describe('personal connections', () => {
	const ntfy = (topic: string) => ({
		name: topic,
		provider: 'ntfy',
		events: ['*'],
		config: { serverUrl: baseUrl, topic }
	});

	beforeEach(() => {
		testDb.db.delete(user).run();
		testDb.db
			.insert(user)
			.values([
				createTestUser({ id: 'asker', username: 'asker', email: 'a@test.local', role: 'user' }),
				createTestUser({ id: 'other', username: 'other', email: 'o@test.local', role: 'user' })
			])
			.run();
	});

	it('get what concerns their owner, and never reach a private address', async () => {
		const instance = await store.create({ ...ntfy('instance') });
		const asker = await new NotificationConnectionStore('asker').create(ntfy('asker'));
		const other = await new NotificationConnectionStore('other').create(ntfy('other'));

		await new NotificationDeliveryService().publish(
			'request_approved',
			{ event: 'request_approved', media: { type: 'movie', title: 'Arrival' } },
			['asker']
		);

		expect(received.map(({ path }) => path)).toEqual(['/instance']);
		expect(await deliveriesFor(instance.id)).toMatchObject([{ ok: true }]);
		expect(await deliveriesFor(asker.id)).toMatchObject([
			{ ok: false, error: expect.stringMatching(/private|internal/i) }
		]);
		expect(await deliveriesFor(other.id)).toEqual([]);
	});

	it('are out of reach of the admin, of other users, and of admin-only providers', async () => {
		const own = new NotificationConnectionStore('asker');
		const { id } = await own.create(ntfy('asker'));

		for (const elsewhere of [store, new NotificationConnectionStore('other')]) {
			expect(await elsewhere.list()).toEqual([]);
			expect(await elsewhere.get(id)).toBeNull();
			expect(await elsewhere.update(id, { name: 'taken' })).toBeNull();
			expect(await elsewhere.delete(id)).toBe(false);
		}
		expect(await new NotificationDeliveryService().test(id, 'other')).toMatchObject({
			error: 'Connection not found'
		});
		await expect(
			own.create({ name: 'x', provider: 'webhook', events: [], config: { url: baseUrl } })
		).rejects.toThrow(/admin/);
		await expect(own.update(id, { provider: 'smtp' })).rejects.toThrow(/admin/);
		expect((await own.update(id, { events: ['grab', 'request_declined'] }))?.events).toEqual([
			'request_declined'
		]);
	});

	it('may use a server on the local network once the instance does', async () => {
		await store.create({
			...ntfy('instance'),
			config: { serverUrl: 'http://192.168.1.5:8090/ntfy/', topic: 'x' }
		});
		expect(await new NotificationConnectionStore('asker').personalNetworkPolicy()).toEqual({
			allowedOrigins: ['http://192.168.1.5:8090']
		});
	});
});

describe('NotificationDeliveryService.retry', () => {
	it('re-sends a failed attempt with the stored message', async () => {
		const delivery = new NotificationDeliveryService();
		const connection = await store.create({
			name: 'Retry probe',
			provider: 'webhook',
			events: ['*'],
			config: { url: 'http://127.0.0.1:1/dead' }
		});

		await delivery.publish('import', {
			event: 'import',
			media: { type: 'movie', title: 'Arrival', year: 2016 }
		});
		const [failure] = await deliveriesFor(connection.id);
		expect(failure.ok).toBe(false);
		expect(JSON.parse(String(failure.message)).title).toBe('Imported: Arrival (2016)');

		await store.update(connection.id, { config: { url: `${baseUrl}/retried` } });
		const result = await delivery.retry(failure.id);

		expect(result.ok).toBe(true);
		expect(received.at(-1)?.path).toBe('/retried');
		expect(received.at(-1)?.body.title).toBe('Imported: Arrival (2016)');
		const rows = await deliveriesFor(connection.id);
		expect(rows.filter((row) => row.ok)).toHaveLength(1);
	});
});
