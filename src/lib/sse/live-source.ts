/**
 * One connection per tab for every live stream.
 *
 * Over HTTP/1.1 a browser opens at most six connections to a site, all tabs
 * together, and an EventSource keeps one for as long as it is open. With one
 * EventSource per stream, two open windows used them all and the next click
 * waited for ever. The streams of a tab therefore share a single EventSource
 * on `/api/live`; `openLiveSource()` hands out what looks like one each.
 */

import { withBase } from '#lib/paths.js';
import { LIVE_STREAM_FAILED, MAX_LIVE_STREAMS, toLiveStreamPath } from './live-paths.js';

/** The part of EventSource that createSSE uses. */
export type LiveEventSource = Pick<
	EventSource,
	'readyState' | 'onerror' | 'addEventListener' | 'removeEventListener' | 'close'
>;

const CONNECTING = 0;
const OPEN = 1;
const CLOSED = 2;

/**
 * A page change closes some streams and opens others within a few
 * milliseconds; waiting for all of them opens one connection, not several.
 */
const SETTLE_MS = 50;

interface Connection {
	source: EventSource;
	/** Who listens to each stream, in the order the streams were asked for. */
	streams: Map<string, Set<SharedSource>>;
}

const sources = new Set<SharedSource>();
let current: Connection | null = null;
/** Replaces `current` once it is open, so that no event falls in between. */
let next: Connection | null = null;
let settleTimer: ReturnType<typeof setTimeout> | null = null;

class SharedSource extends EventTarget {
	readyState: number = CONNECTING;
	onerror: EventSource['onerror'] = null;
	readonly eventNames = new Set<string>();

	constructor(readonly path: string) {
		super();
		sources.add(this);
		scheduleConnect();
	}

	override addEventListener(
		type: string,
		listener: EventListenerOrEventListenerObject | null,
		options?: boolean | AddEventListenerOptions
	): void {
		this.eventNames.add(type);
		super.addEventListener(type, listener, options);
	}

	opened(): void {
		if (this.readyState !== CONNECTING) return;
		this.readyState = OPEN;
		this.dispatchEvent(new Event('open'));
	}

	failed(): void {
		if (this.readyState === CLOSED) return;
		this.close();
		this.onerror?.call(this as unknown as EventSource, new Event('error'));
	}

	close(): void {
		if (this.readyState === CLOSED) return;
		this.readyState = CLOSED;
		sources.delete(this);
		if (sources.size > 0) scheduleConnect();
		else disconnect();
	}
}

function disconnect(): void {
	if (settleTimer) clearTimeout(settleTimer);
	settleTimer = null;
	current?.source.close();
	next?.source.close();
	current = next = null;
}

function scheduleConnect(): void {
	settleTimer ??= setTimeout(connect, SETTLE_MS);
}

function connect(): void {
	settleTimer = null;

	const streams: Connection['streams'] = new Map();
	for (const source of sources) {
		const listeners = streams.get(source.path);
		if (listeners) listeners.add(source);
		else streams.set(source.path, new Set([source]));
	}

	const query = new URLSearchParams();
	for (const path of streams.keys()) query.append('stream', path);
	const connection: Connection = {
		source: new EventSource(withBase(`/api/live?${query}`)),
		streams
	};
	next?.source.close();
	next = connection;

	connection.source.addEventListener('open', () => {
		if (next !== connection) return;
		current?.source.close();
		current = connection;
		next = null;
		for (const listeners of streams.values()) {
			for (const source of listeners) source.opened();
		}
	});

	// The server is away, or refused every stream: each one retries by itself.
	connection.source.onerror = () => {
		if (connection !== current && connection !== next) return;
		const affected = [...sources];
		disconnect();
		for (const source of affected) source.failed();
	};

	let index = 0;
	for (const listeners of streams.values()) {
		const prefix = `${index++}:`;
		const names = new Set([...listeners].flatMap((source) => [...source.eventNames]));
		for (const name of names) {
			connection.source.addEventListener(prefix + name, (event) => {
				for (const source of listeners) {
					if (source.readyState !== OPEN) continue;
					source.dispatchEvent(new MessageEvent(name, { data: (event as MessageEvent).data }));
				}
			});
		}
		connection.source.addEventListener(prefix + LIVE_STREAM_FAILED, () => {
			for (const source of listeners) source.failed();
		});
	}
}

/**
 * Listen to a live stream. Streams that `/api/live` does not carry, and those
 * beyond what it accepts, get an EventSource of their own.
 */
export function openLiveSource(url: string): LiveEventSource {
	const path = toLiveStreamPath(url);
	if (path === null || sources.size >= MAX_LIVE_STREAMS) return new EventSource(url);
	return new SharedSource(path) as unknown as LiveEventSource;
}
