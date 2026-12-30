import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const navigation = vi.hoisted(() => ({ arrive: () => {} }));
vi.mock('$app/env', () => ({ browser: true }));
vi.mock('$app/navigation', () => ({
	afterNavigate: (callback: (navigation: object) => void) => {
		navigation.arrive = () => callback({ shallow: false, type: 'enter' });
	},
	beforeNavigate: () => {}
}));

const { createSSE } = await import('./create-sse.svelte.js');

/** A server that answers, or does not. */
const server = { up: false, attempts: 0 };

class FakeEventSource extends EventTarget {
	static readonly OPEN = 1;
	readyState = 0;
	onerror: ((event: Event) => void) | null = null;

	constructor() {
		super();
		server.attempts++;
		setTimeout(() => {
			if (server.up) {
				this.readyState = FakeEventSource.OPEN;
				this.dispatchEvent(new Event('open'));
			} else {
				this.onerror?.(new Event('error'));
			}
		});
	}

	close() {
		this.readyState = 2;
	}
}

describe('createSSE', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.stubGlobal('EventSource', FakeEventSource);
		server.up = false;
		server.attempts = 0;
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	const minutes = (count: number) => vi.advanceTimersByTimeAsync(count * 60_000);

	it('comes back by itself after a long outage', async () => {
		const sse = createSSE('/api/stream', {});
		navigation.arrive();
		await minutes(60);
		expect(sse.isConnected).toBe(false);
		expect(sse.maxRetriesExceeded).toBe(false);

		server.up = true;
		await minutes(1);
		expect(sse.isConnected).toBe(true);
		expect(sse.reconnectCount).toBe(0);
		sse.close();
	});

	it('waits half a minute between attempts once the outage lasts', async () => {
		const sse = createSSE('/api/stream', {});
		navigation.arrive();
		await minutes(10);
		const before = server.attempts;
		await minutes(10);
		expect(server.attempts - before).toBeGreaterThanOrEqual(19);
		expect(server.attempts - before).toBeLessThanOrEqual(20);
		sse.close();
	});

	it('waits with a tab opened in the background until it is shown', async () => {
		server.up = true;
		const tab = Object.assign(new EventTarget(), { hidden: true });
		vi.stubGlobal('document', tab);
		const sse = createSSE('/api/stream', {});
		navigation.arrive();
		await minutes(5);
		expect(server.attempts).toBe(0);
		expect(sse.isPaused).toBe(true);
		sse.close();
	});

	it('still stops where a page asks for a limit', async () => {
		const sse = createSSE('/api/stream', {}, { maxRetries: 2 });
		navigation.arrive();
		await minutes(10);
		expect(server.attempts).toBe(3);
		expect(sse.maxRetriesExceeded).toBe(true);
		sse.close();
	});
});
