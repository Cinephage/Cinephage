import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openLiveSource, type LiveEventSource } from './live-source.js';

class FakeEventSource extends EventTarget {
	static all: FakeEventSource[] = [];
	readyState = 0;
	onerror: ((event: Event) => void) | null = null;

	constructor(readonly url: string) {
		super();
		FakeEventSource.all.push(this);
	}
	open() {
		this.readyState = 1;
		this.dispatchEvent(new Event('open'));
	}
	emit(name: string, data: unknown) {
		this.dispatchEvent(new MessageEvent(name, { data: JSON.stringify(data) }));
	}
	close() {
		this.readyState = 2;
	}
}

const connections = () => FakeEventSource.all;
const openConnections = () => connections().filter((source) => source.readyState !== 2);
const streamsOf = (source: FakeEventSource) =>
	new URL(source.url, 'http://localhost').searchParams.getAll('stream');
const settle = () => vi.advanceTimersByTime(100);

const opened: LiveEventSource[] = [];
function listen(url: string, name: string) {
	const source = openLiveSource(url);
	opened.push(source);
	const heard: unknown[] = [];
	const onerror = vi.fn();
	source.onerror = onerror;
	source.addEventListener(name, (event: Event) =>
		heard.push(JSON.parse((event as MessageEvent).data))
	);
	return { source, heard, onerror };
}

beforeEach(() => {
	vi.useFakeTimers();
	FakeEventSource.all = [];
	vi.stubGlobal('EventSource', FakeEventSource);
});
afterEach(() => {
	for (const source of opened.splice(0)) source.close();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe('openLiveSource', () => {
	it('reads all streams of the tab over one connection', () => {
		const scan = listen('/api/library/scan/status', 'status');
		const tasks = listen('/api/tasks/stream', 'task:started');
		settle();

		expect(connections()).toHaveLength(1);
		const [connection] = connections();
		expect(streamsOf(connection)).toEqual(['/api/library/scan/status', '/api/tasks/stream']);
		expect(scan.source.readyState).toBe(0);
		connection.open();
		expect(scan.source.readyState).toBe(1);

		connection.emit('0:status', { scanning: true });
		connection.emit('1:task:started', { taskId: 'a' });
		connection.emit('1:status', { not: 'for the scan' });
		expect(scan.heard).toEqual([{ scanning: true }]);
		expect(tasks.heard).toEqual([{ taskId: 'a' }]);
	});

	it('asks once for a stream that two places listen to', () => {
		const one = listen('/api/requests/stream', 'requests:refresh');
		const two = listen('/api/requests/stream', 'requests:refresh');
		settle();
		expect(streamsOf(connections()[0])).toEqual(['/api/requests/stream']);
		connections()[0].open();
		connections()[0].emit('0:requests:refresh', { requestId: 'r' });
		expect([one.heard.length, two.heard.length]).toEqual([1, 1]);
	});

	it('keeps the old connection until the new one is open', () => {
		const scan = listen('/api/library/scan/status', 'progress');
		settle();
		const [first] = connections();
		first.open();
		const activity = listen('/api/activity/stream', 'activity:new');
		settle();
		const second = connections()[1];

		first.emit('0:progress', 1);
		expect(first.readyState).toBe(1);
		second.open();
		expect(first.readyState).toBe(2);
		second.emit('0:progress', 2);
		second.emit('1:activity:new', 3);
		expect(scan.heard).toEqual([1, 2]);
		expect(activity.heard).toEqual([3]);
	});

	it('opens one connection for a page change, without the stream that was left', () => {
		listen('/api/library/scan/status', 'status');
		const dashboard = listen('/api/dashboard/stream', 'x');
		settle();
		connections()[0].open();
		dashboard.source.close();
		listen('/api/activity/stream', 'y');
		settle();
		expect(connections()).toHaveLength(2);
		expect(streamsOf(connections()[1])).toEqual([
			'/api/library/scan/status',
			'/api/activity/stream'
		]);
	});

	it('closes the connection at once with its last stream', () => {
		const scan = listen('/api/library/scan/status', 'status');
		settle();
		connections()[0].open();
		scan.source.close();
		expect(openConnections()).toHaveLength(0);
		settle();
		expect(connections()).toHaveLength(1);
	});

	it('reports a lost connection to every stream', () => {
		const scan = listen('/api/library/scan/status', 'status');
		const tasks = listen('/api/tasks/stream', 'x');
		settle();
		connections()[0].open();
		connections()[0].onerror?.(new Event('error'));
		expect(scan.onerror).toHaveBeenCalledTimes(1);
		expect(tasks.onerror).toHaveBeenCalledTimes(1);
		expect(scan.source.readyState).toBe(2);
		settle();
		expect(openConnections()).toHaveLength(0);
	});

	it('reports a refused stream only to those who asked for it', () => {
		const dashboard = listen('/api/dashboard/stream', 'x');
		const requests = listen('/api/requests/stream', 'requests:refresh');
		settle();
		connections()[0].open();
		connections()[0].emit('0:live-stream-failed', { status: 403 });
		expect(dashboard.onerror).toHaveBeenCalledTimes(1);
		expect(requests.onerror).not.toHaveBeenCalled();
		connections()[0].emit('1:requests:refresh', 1);
		expect(requests.heard).toEqual([1]);
	});

	it('gives any other address a connection of its own', () => {
		listen('/api/something/else', 'x');
		expect(connections().map((source) => source.url)).toEqual(['/api/something/else']);
	});
});
