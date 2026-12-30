import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const tlsConnect = vi.hoisted(() => vi.fn());

vi.mock('tls', () => ({ connect: tlsConnect }));

import { testNntpConnection } from './NntpTestUtils.js';

class FakeSocket extends EventEmitter {
	destroy = vi.fn();
	write = vi.fn();
}

let socket: FakeSocket;
let tlsOptions: Record<string, unknown> | undefined;

beforeEach(() => {
	socket = new FakeSocket();
	tlsOptions = undefined;
	tlsConnect.mockReset();
	tlsConnect.mockImplementation((options: Record<string, unknown>) => {
		tlsOptions = options;
		queueMicrotask(() => socket.emit('data', Buffer.from('200 news.example ready\r\n')));
		return socket;
	});
});

describe('testNntpConnection TLS verification', () => {
	it('verifies the server certificate by default', async () => {
		const result = await testNntpConnection('news.example', 563, true);

		expect(result.success).toBe(true);
		expect(tlsOptions).toMatchObject({ rejectUnauthorized: true });
	});

	it('skips verification only when the server explicitly allows invalid certificates', async () => {
		const result = await testNntpConnection('news.example', 563, true, null, null, {
			allowInvalidCerts: true
		});

		expect(result.success).toBe(true);
		expect(tlsOptions).toMatchObject({ rejectUnauthorized: false });
	});
});
