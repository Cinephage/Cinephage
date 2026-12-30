import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const tlsConnect = vi.hoisted(() => vi.fn());

vi.mock('tls', () => ({ connect: tlsConnect }));

import { NntpConnection } from './NntpConnection.js';

class FakeSocket extends EventEmitter {
	destroy = vi.fn();
	write = vi.fn();
	setKeepAlive = vi.fn();
	setTimeout = vi.fn();
}

let socket: FakeSocket;
let tlsOptions: Record<string, unknown> | undefined;

beforeEach(() => {
	socket = new FakeSocket();
	tlsOptions = undefined;
	tlsConnect.mockReset();
	tlsConnect.mockImplementation((options: Record<string, unknown>, callback?: () => void) => {
		tlsOptions = options;
		queueMicrotask(() => {
			callback?.();
			socket.emit('data', Buffer.from('200 news.example ready\r\n'));
		});
		return socket;
	});
});

afterEach(() => {
	vi.restoreAllMocks();
});

async function connectWith(allowInvalidCerts?: boolean): Promise<NntpConnection> {
	const connection = new NntpConnection({
		host: 'news.example',
		port: 563,
		useSsl: true,
		...(allowInvalidCerts === undefined ? {} : { allowInvalidCerts })
	});
	await connection.connect();
	return connection;
}

function cleanup(connection: NntpConnection): void {
	(connection as unknown as { cleanup: () => void }).cleanup();
}

describe('NntpConnection TLS verification', () => {
	it('verifies the server certificate by default', async () => {
		const connection = await connectWith();

		expect(tlsOptions).toMatchObject({
			host: 'news.example',
			port: 563,
			rejectUnauthorized: true
		});

		cleanup(connection);
	});

	it('skips verification only when the server explicitly allows invalid certificates', async () => {
		const connection = await connectWith(true);

		expect(tlsOptions).toMatchObject({
			host: 'news.example',
			port: 563,
			rejectUnauthorized: false
		});

		cleanup(connection);
	});
});
