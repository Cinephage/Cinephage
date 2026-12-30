import { describe, expect, it, vi } from 'vitest';
import { createHub, type HubConnection } from './hub.js';

describe('realtime hub', () => {
	it('registers independent connections per device and reports online by any connection', () => {
		const hub = createHub();
		const sendsA: Array<[string, unknown]> = [];
		const sendsB: Array<[string, unknown]> = [];
		const a = hub.register({
			userId: 'u1',
			deviceId: 'd1',
			send: (event, data) => sendsA.push([event, data])
		});
		const b = hub.register({
			userId: 'u1',
			deviceId: 'd1',
			send: (event, data) => sendsB.push([event, data])
		});

		expect(hub.isOnline('d1')).toBe(true);
		expect(hub.onlineDeviceIds()).toEqual(['d1']);
		expect(hub.sendToDevice('d1', 'ping', { n: 1 })).toBe(2);
		expect(sendsA).toEqual([['ping', { n: 1 }]]);
		expect(sendsB).toEqual([['ping', { n: 1 }]]);

		a.close();
		expect(hub.isOnline('d1')).toBe(true);
		b.close();
		expect(hub.isOnline('d1')).toBe(false);
		expect(hub.onlineDeviceIds()).toEqual([]);
	});

	it('reports the newest connection start time per device and null when offline', () => {
		let clock = 1000;
		const hub = createHub({ now: () => clock });
		expect(hub.connectionStartedAt('d1')).toBeNull();

		const a = hub.register({ userId: 'u1', deviceId: 'd1', send: () => {} });
		expect(hub.connectionStartedAt('d1')).toBe(1000);
		clock = 2000;
		const b = hub.register({ userId: 'u1', deviceId: 'd1', send: () => {} });
		expect(hub.connectionStartedAt('d1')).toBe(2000);
		expect(hub.connectionsForUser('u1').find((item) => item.id === b.id)?.createdAt).toBe(2000);

		hub.register({ userId: 'u1', deviceId: 'd2', send: () => {} });
		expect(hub.connectionStartedAt('d2')).toBe(2000);

		a.close();
		expect(hub.connectionStartedAt('d1')).toBe(2000);
		b.close();
		expect(hub.connectionStartedAt('d1')).toBeNull();

		clock = 3000;
		hub.register({ userId: 'u1', deviceId: 'd1', send: () => {} });
		expect(hub.connectionStartedAt('d1')).toBe(3000);
		hub.reset();
		expect(hub.connectionStartedAt('d1')).toBeNull();
	});

	it('scopes sends by user and supports per-connection payloads', () => {
		const hub = createHub();
		const u1: Array<[string, unknown]> = [];
		const u2: unknown[] = [];
		hub.register({ userId: 'u1', deviceId: 'd1', send: (event, data) => u1.push([event, data]) });
		hub.register({ userId: 'u1', deviceId: 'd2', send: (event, data) => u1.push([event, data]) });
		hub.register({ userId: 'u2', deviceId: 'd3', send: (_event, data) => u2.push(data) });

		hub.sendToUser('u1', 'devices', (connection: HubConnection) => ({
			current: connection.deviceId
		}));
		expect(u1).toEqual([
			['devices', { current: 'd1' }],
			['devices', { current: 'd2' }]
		]);
		expect(u2).toEqual([]);
	});

	it('closes every connection of a device and drops a failing connection', () => {
		const hub = createHub();
		const good = vi.fn();
		hub.register({ userId: 'u1', deviceId: 'd1', send: good });
		hub.register({
			userId: 'u1',
			deviceId: 'd2',
			send: () => {
				throw new Error('gone');
			}
		});

		expect(hub.closeDevice('d1')).toBe(1);
		expect(hub.isOnline('d1')).toBe(false);
		hub.sendToDevice('d2', 'x', {});
		expect(hub.isOnline('d2')).toBe(false);
	});
});
