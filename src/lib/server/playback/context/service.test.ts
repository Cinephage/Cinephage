import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHub, type RealtimeHub } from '#lib/server/realtime/hub.js';
import {
	PlaybackContextError,
	PlaybackContextService,
	clampPosition,
	positionAt
} from './index.js';

const BASE = 1_760_000_000_000;

let now = BASE;
let hub: RealtimeHub;
let writer: ReturnType<typeof vi.fn>;
let service: PlaybackContextService;

function advance(ms: number) {
	now += ms;
}

function createSolo(overrides: Record<string, unknown> = {}) {
	return service.createPlayback({
		userId: 'owner',
		userName: 'Owner',
		deviceId: 'dev-1',
		deviceName: 'Living TV',
		media: { kind: 'movie', fileId: 'file-1', title: 'Movie One', durationSec: 100 },
		...overrides
	});
}

function catchError(fn: () => unknown): unknown {
	try {
		fn();
	} catch (error) {
		return error;
	}
	return null;
}

function makeCrowd(playbackId: string) {
	service.intent(
		playbackId,
		{ intent: 'attachRenderer', deviceId: 'dev-2' },
		{ userId: 'owner', deviceId: 'dev-1', targetDeviceName: 'Phone' }
	);
}

function readyBoth(playbackId: string, opts: { isPlaying?: boolean } = {}) {
	const when = now;
	service.reportRenderer(
		playbackId,
		{ status: 'ready', positionSec: 0, when, isPlaying: opts.isPlaying ?? false },
		{ userId: 'owner', deviceId: 'dev-1' }
	);
	return service.reportRenderer(
		playbackId,
		{ status: 'ready', positionSec: 0, when, isPlaying: opts.isPlaying ?? false },
		{ userId: 'owner', deviceId: 'dev-2' }
	);
}

function listen(userId: string, deviceId: string): Array<[string, unknown]> {
	const events: Array<[string, unknown]> = [];
	hub.register({ userId, deviceId, send: (event, data) => events.push([event, data]) });
	return events;
}

function eventsOf(events: Array<[string, unknown]>, name: string): unknown[] {
	return events.filter(([event]) => event === name).map(([, data]) => data);
}

beforeEach(() => {
	now = BASE;
	hub = createHub({ now: () => now });
	writer = vi.fn();
	service = new PlaybackContextService({
		now: () => now,
		sweepIntervalMs: 0,
		progressWriter: writer as never,
		hub
	});
});

afterEach(() => {
	service.dispose();
});

describe('timeline helpers', () => {
	it('extrapolates playing positions and clamps to the allowed range', () => {
		expect(positionAt('playing', 10, BASE, BASE + 5000)).toBe(15);
		expect(positionAt('playing', 10, BASE + 5000, BASE)).toBe(10);
		expect(positionAt('paused', 10, BASE, BASE + 5000)).toBe(10);
		expect(clampPosition(-5)).toBe(0);
		expect(clampPosition(999_999_999)).toBe(604_800);
	});
});

describe('solo fast path', () => {
	it('starts waiting for load, plays on ready and freezes on pause', () => {
		const created = createSolo({ startAtSec: 12, autoplay: true });
		expect(created).toMatchObject({
			state: 'waiting',
			waitingReason: 'load',
			positionSec: 12,
			crowd: false,
			repeat: 'off',
			joinable: false,
			invites: []
		});
		expect(created.members).toEqual([{ userId: 'owner', name: 'Owner', role: 'owner' }]);
		expect(created.renderers).toMatchObject([
			{
				deviceId: 'dev-1',
				name: 'Living TV',
				ready: false,
				buffering: false,
				ignoreWait: false,
				pingMs: 500
			}
		]);

		const ready = service.reportRenderer(
			created.id,
			{ status: 'ready', positionSec: 12, when: now, isPlaying: false },
			{ userId: 'owner', deviceId: 'dev-1' }
		)!;
		expect(ready).toMatchObject({
			state: 'playing',
			waitingReason: null,
			positionSec: 12,
			anchorAt: now
		});

		advance(5000);
		const paused = service.intent(
			created.id,
			{ intent: 'pause' },
			{ userId: 'owner', deviceId: 'dev-1' }
		)!;
		expect(paused).toMatchObject({ state: 'paused', positionSec: 17, anchorAt: now });
	});

	it('seek while playing keeps playing from the new position; buffering waits for ready', () => {
		const created = createSolo();
		service.reportRenderer(
			created.id,
			{ status: 'ready', positionSec: 0, when: now },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		advance(1000);
		const sought = service.intent(
			created.id,
			{ intent: 'seek', positionSec: 40 },
			{ userId: 'owner', deviceId: 'dev-1' }
		)!;
		expect(sought).toMatchObject({ state: 'playing', positionSec: 40, anchorAt: now });

		advance(2000);
		const buffering = service.reportRenderer(
			created.id,
			{ status: 'buffering', positionSec: 42 },
			{ userId: 'owner', deviceId: 'dev-1' }
		)!;
		expect(buffering).toMatchObject({ state: 'waiting', waitingReason: 'buffer', positionSec: 42 });
		expect(buffering.renderers[0]).toMatchObject({ ready: false, buffering: true });

		const resumed = service.reportRenderer(
			created.id,
			{ status: 'ready', positionSec: 42, when: now, isPlaying: false },
			{ userId: 'owner', deviceId: 'dev-1' }
		)!;
		expect(resumed).toMatchObject({ state: 'playing', anchorAt: now, positionSec: 42 });
	});

	it('autoplay false lands paused on ready, while unpause while waiting sets resume', () => {
		const pausedSolo = createSolo({ autoplay: false });
		const pausedReady = service.reportRenderer(
			pausedSolo.id,
			{ status: 'ready', positionSec: 0, when: now },
			{ userId: 'owner', deviceId: 'dev-1' }
		)!;
		expect(pausedReady).toMatchObject({ state: 'paused', anchorAt: now });

		const created = createSolo({ autoplay: false });
		const unpaused = service.intent(
			created.id,
			{ intent: 'unpause' },
			{ userId: 'owner', deviceId: 'dev-1' }
		)!;
		expect(unpaused.state).toBe('waiting');
		const ready = service.reportRenderer(
			created.id,
			{ status: 'ready', positionSec: 0, when: now },
			{ userId: 'owner', deviceId: 'dev-1' }
		)!;
		expect(ready).toMatchObject({ state: 'playing', anchorAt: now });
	});

	it('reports progress for the owner without a client POST', () => {
		const created = createSolo();
		service.reportRenderer(
			created.id,
			{ status: 'ready', positionSec: 0, when: now },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		advance(10_000);
		service.intent(created.id, { intent: 'pause' }, { userId: 'owner', deviceId: 'dev-1' });
		expect(writer).toHaveBeenCalledWith(
			'owner',
			expect.objectContaining({
				kind: 'movie',
				fileId: 'file-1',
				positionSec: 10,
				durationSec: 100,
				completed: false
			})
		);
	});

	it('ends with completed progress on stop and natural end', () => {
		const created = createSolo();
		service.reportRenderer(
			created.id,
			{ status: 'ready', positionSec: 0, when: now },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		advance(96_000);
		const stopped = service.intent(
			created.id,
			{ intent: 'stop' },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		expect(stopped).toBeNull();
		expect(writer).toHaveBeenCalledWith(
			'owner',
			expect.objectContaining({ positionSec: 96, completed: true })
		);

		const second = createSolo();
		service.reportRenderer(
			second.id,
			{ status: 'ready', positionSec: 0, when: now },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		advance(30_000);
		const ended = service.reportRenderer(
			second.id,
			{ status: 'ended' },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		expect(ended).toBeNull();
	});
});

describe('crowd rules', () => {
	it('waits for all renderers and schedules the start by the highest ping margin', () => {
		const created = createSolo();
		makeCrowd(created.id);
		service.reportRenderer(
			created.id,
			{ status: 'ready', positionSec: 0, when: now, pingMs: 1200 },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		expect(service.getPlayback('owner', created.id).state).toBe('waiting');
		const ready = readyBoth(created.id);
		expect(ready).toMatchObject({ state: 'playing', anchorAt: now + 2400 });
		expect(ready!.crowd).toBe(true);
	});

	it('freezes on buffering, keeps other renderers ready, and resumes when the buffer clears', () => {
		const created = createSolo();
		makeCrowd(created.id);
		readyBoth(created.id);
		const start = service.getPlayback('owner', created.id);
		expect(start.state).toBe('playing');
		advance(5000);

		const buffering = service.reportRenderer(
			created.id,
			{ status: 'buffering' },
			{ userId: 'owner', deviceId: 'dev-2' }
		)!;
		expect(buffering).toMatchObject({
			state: 'waiting',
			waitingReason: 'buffer',
			positionSec: 4
		});
		expect(buffering.renderers.find((r) => r.deviceId === 'dev-1')).toMatchObject({ ready: true });
		expect(buffering.renderers.find((r) => r.deviceId === 'dev-2')).toMatchObject({
			ready: false,
			buffering: true
		});

		const resumed = service.reportRenderer(
			created.id,
			{ status: 'ready', positionSec: 4, when: now, isPlaying: false },
			{ userId: 'owner', deviceId: 'dev-2' }
		)!;
		expect(resumed).toMatchObject({ state: 'playing', anchorAt: now + 1000 });
	});

	it('seek from playing waits for every renderer with ready reset and resumes after all ready', () => {
		const created = createSolo();
		makeCrowd(created.id);
		readyBoth(created.id);
		advance(2000);
		const sought = service.intent(
			created.id,
			{ intent: 'seek', positionSec: 25 },
			{ userId: 'owner', deviceId: 'dev-1' }
		)!;
		expect(sought).toMatchObject({ state: 'waiting', waitingReason: 'seek', positionSec: 25 });
		expect(sought.renderers.every((r) => !r.ready && !r.buffering)).toBe(true);
		expect(
			service.reportRenderer(
				created.id,
				{ status: 'ready', positionSec: 25, when: now },
				{ userId: 'owner', deviceId: 'dev-1' }
			)!.state
		).toBe('waiting');
		const done = service.reportRenderer(
			created.id,
			{ status: 'ready', positionSec: 25, when: now },
			{ userId: 'owner', deviceId: 'dev-2' }
		)!;
		expect(done).toMatchObject({ state: 'playing', anchorAt: now + 1000 });
	});

	it('rejects a ready report off by more than 0.5 s and accepts the 60 s catch-up tolerance while playing', () => {
		const created = createSolo();
		makeCrowd(created.id);
		readyBoth(created.id);
		service.intent(
			created.id,
			{ intent: 'seek', positionSec: 10 },
			{ userId: 'owner', deviceId: 'dev-1' }
		);

		const rejected = service.reportRenderer(
			created.id,
			{ status: 'ready', positionSec: 12, when: now, isPlaying: false },
			{ userId: 'owner', deviceId: 'dev-1' }
		)!;
		expect(rejected.renderers.find((r) => r.deviceId === 'dev-1')).toMatchObject({ ready: false });

		const accepted = service.reportRenderer(
			created.id,
			{ status: 'ready', positionSec: 12, when: now, isPlaying: false },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		// Still rejected at 2 s off; re-seek to demonstrate acceptance around 0.2 s.
		expect(accepted!.renderers.find((r) => r.deviceId === 'dev-1')!.ready).toBe(false);
		const close = service.reportRenderer(
			created.id,
			{ status: 'ready', positionSec: 10.2, when: now, isPlaying: false },
			{ userId: 'owner', deviceId: 'dev-1' }
		)!;
		expect(close.renderers.find((r) => r.deviceId === 'dev-1')).toMatchObject({ ready: true });

		const catchUp = service.reportRenderer(
			created.id,
			{ status: 'ready', positionSec: 65, when: now, isPlaying: true },
			{ userId: 'owner', deviceId: 'dev-2' }
		)!;
		expect(catchUp.renderers.find((r) => r.deviceId === 'dev-2')).toMatchObject({ ready: true });
		expect(catchUp.state).toBe('playing');
	});

	it('schedules a future start on crowd unpause and pauses while waiting with resume=false', () => {
		const created = createSolo();
		makeCrowd(created.id);
		readyBoth(created.id);
		service.intent(created.id, { intent: 'pause' }, { userId: 'owner', deviceId: 'dev-1' });
		advance(2000);
		const unpaused = service.intent(
			created.id,
			{ intent: 'unpause' },
			{ userId: 'owner', deviceId: 'dev-1' }
		)!;
		expect(unpaused).toMatchObject({ state: 'playing', anchorAt: now + 1000 });

		service.intent(
			created.id,
			{ intent: 'seek', positionSec: 30 },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		const stillWaiting = service.intent(
			created.id,
			{ intent: 'pause' },
			{ userId: 'owner', deviceId: 'dev-1' }
		)!;
		expect(stillWaiting).toMatchObject({ state: 'waiting', waitingReason: 'seek' });
		const readyDone = service.reportRenderer(
			created.id,
			{ status: 'ready', positionSec: 30, when: now },
			{ userId: 'owner', deviceId: 'dev-1' }
		)!;
		expect(readyDone.state).toBe('waiting');
		const finished = service.reportRenderer(
			created.id,
			{ status: 'ready', positionSec: 30, when: now },
			{ userId: 'owner', deviceId: 'dev-2' }
		)!;
		expect(finished).toMatchObject({ state: 'paused', anchorAt: now });
	});

	it('attaches a renderer while playing by freezing and waiting, and detaching finishes the wait for solo', () => {
		const created = createSolo();
		service.reportRenderer(
			created.id,
			{ status: 'ready', positionSec: 0, when: now },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		advance(4000);
		const attached = service.intent(
			created.id,
			{ intent: 'attachRenderer', deviceId: 'dev-2' },
			{ userId: 'owner', deviceId: 'dev-1', targetDeviceName: 'Phone' }
		)!;
		expect(attached).toMatchObject({
			state: 'waiting',
			waitingReason: 'load',
			positionSec: 4,
			crowd: true
		});
		expect(attached.renderers[0]).toMatchObject({ deviceId: 'dev-1', ready: true });
		expect(attached.renderers[1]).toMatchObject({ deviceId: 'dev-2', ready: false });

		const detached = service.intent(
			created.id,
			{ intent: 'detachRenderer', deviceId: 'dev-2' },
			{ userId: 'owner', deviceId: 'dev-1' }
		)!;
		expect(detached).toMatchObject({ state: 'playing', anchorAt: now, crowd: false });
		expect(detached.renderers).toHaveLength(1);
	});

	it('times out a waiting barrier to playing or paused at 30 s', () => {
		const created = createSolo();
		makeCrowd(created.id);
		service.reportRenderer(
			created.id,
			{ status: 'ready', positionSec: 0, when: now },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		advance(30_001);
		service.sweep();
		const after = service.getPlayback('owner', created.id);
		expect(after).toMatchObject({
			state: 'playing',
			waitingReason: null,
			anchorAt: BASE + 30_001 + 1000
		});

		service.intent(created.id, { intent: 'pause' }, { userId: 'owner', deviceId: 'dev-1' });
		service.intent(
			created.id,
			{ intent: 'seek', positionSec: 5 },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		advance(30_001);
		service.sweep();
		const paused = service.getPlayback('owner', created.id);
		expect(paused).toMatchObject({ state: 'paused', waitingReason: null, anchorAt: now });
	});

	it('removes an offline renderer in crowd and keeps the solo slot for reconnect', () => {
		const created = createSolo();
		hub.register({ userId: 'owner', deviceId: 'dev-1', send: () => {} });
		service.deviceOffline('dev-1');
		expect(service.getPlayback('owner', created.id).renderers).toHaveLength(1);

		makeCrowd(created.id);
		service.deviceOffline('dev-2');
		const after = service.getPlayback('owner', created.id);
		expect(after.renderers.map((r) => r.deviceId)).toEqual(['dev-1']);
	});
});

describe('queue and item rules', () => {
	function createQueue() {
		return service.createPlayback({
			userId: 'owner',
			userName: 'Owner',
			deviceId: 'dev-1',
			deviceName: 'TV',
			media: { kind: 'movie', fileId: 'a', title: 'A', durationSec: 100 },
			queue: [
				{ kind: 'movie', fileId: 'a', title: 'A', durationSec: 100 },
				{ kind: 'movie', fileId: 'b', title: 'B', durationSec: 100 },
				{ kind: 'movie', fileId: 'c', title: 'C', durationSec: 100 }
			],
			index: 0
		});
	}

	it('advances next with repeat all/one and ends after the last item', () => {
		const created = createQueue();
		service.reportRenderer(
			created.id,
			{ status: 'ready', positionSec: 0, when: now },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		let snap = service.intent(
			created.id,
			{ intent: 'next' },
			{ userId: 'owner', deviceId: 'dev-1' }
		)!;
		expect(snap).toMatchObject({
			index: 1,
			state: 'waiting',
			waitingReason: 'load',
			positionSec: 0
		});
		expect(snap.media).toMatchObject({ fileId: 'b', title: 'B' });
		snap = service.intent(created.id, { intent: 'next' }, { userId: 'owner', deviceId: 'dev-1' })!;
		expect(snap.index).toBe(2);
		snap = service.intent(
			created.id,
			{ intent: 'setRepeat', mode: 'all' },
			{ userId: 'owner', deviceId: 'dev-1' }
		)!;
		expect(snap.repeat).toBe('all');
		snap = service.intent(created.id, { intent: 'next' }, { userId: 'owner', deviceId: 'dev-1' })!;
		expect(snap.index).toBe(0);
		service.intent(
			created.id,
			{ intent: 'setRepeat', mode: 'one' },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		service.intent(
			created.id,
			{ intent: 'setItem', entryId: snap.queue[2]!.entryId },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		snap = service.intent(created.id, { intent: 'next' }, { userId: 'owner', deviceId: 'dev-1' })!;
		expect(snap.index).toBe(2);
		expect(snap.positionSec).toBe(0);
		service.intent(
			created.id,
			{ intent: 'setRepeat', mode: 'off' },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		expect(
			service.intent(created.id, { intent: 'next' }, { userId: 'owner', deviceId: 'dev-1' })
		).toBeNull();
	});

	it('previous restarts after 3 s, otherwise goes back and wraps with repeat all', () => {
		const created = createQueue();
		service.reportRenderer(
			created.id,
			{ status: 'ready', positionSec: 0, when: now },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		service.intent(
			created.id,
			{ intent: 'setItem', entryId: created.queue[1]!.entryId },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		service.reportRenderer(
			created.id,
			{ status: 'ready', positionSec: 0, when: now },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		service.intent(
			created.id,
			{ intent: 'seek', positionSec: 10 },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		advance(4000);
		let snap = service.intent(
			created.id,
			{ intent: 'previous' },
			{ userId: 'owner', deviceId: 'dev-1' }
		)!;
		expect(snap).toMatchObject({
			index: 1,
			positionSec: 0,
			state: 'waiting',
			waitingReason: 'load'
		});
		advance(1000);
		snap = service.intent(
			created.id,
			{ intent: 'previous' },
			{ userId: 'owner', deviceId: 'dev-1' }
		)!;
		expect(snap.index).toBe(0);
		snap = service.intent(
			created.id,
			{ intent: 'previous' },
			{ userId: 'owner', deviceId: 'dev-1' }
		)!;
		expect(snap.index).toBe(0);
		service.intent(
			created.id,
			{ intent: 'setRepeat', mode: 'all' },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		snap = service.intent(
			created.id,
			{ intent: 'previous' },
			{ userId: 'owner', deviceId: 'dev-1' }
		)!;
		expect(snap.index).toBe(2);
	});

	it('adds, removes and moves queue entries while following the current entry', () => {
		const created = createQueue();
		service.intent(
			created.id,
			{ intent: 'setItem', entryId: created.queue[1]!.entryId },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		let snap = service.intent(
			created.id,
			{ intent: 'queue', entries: [{ kind: 'movie', fileId: 'd', title: 'D' }], mode: 'next' },
			{ userId: 'owner', deviceId: 'dev-1' }
		)!;
		expect(snap.queue.map((e) => e.fileId)).toEqual(['a', 'b', 'd', 'c']);
		expect(snap.index).toBe(1);
		snap = service.intent(
			created.id,
			{ intent: 'moveQueue', entryId: snap.queue[0]!.entryId, index: 3 },
			{ userId: 'owner', deviceId: 'dev-1' }
		)!;
		expect(snap.queue.map((e) => e.fileId)).toEqual(['b', 'd', 'c', 'a']);
		expect(snap.index).toBe(0);
		const current = snap.queue[0]!;
		snap = service.intent(
			created.id,
			{ intent: 'removeQueue', entryIds: [current.entryId] },
			{ userId: 'owner', deviceId: 'dev-1' }
		)!;
		expect(snap.index).toBe(0);
		expect(snap.media.fileId).toBe('d');
		expect(snap.queue.map((e) => e.fileId)).toEqual(['d', 'c', 'a']);
		const all = snapshotQueueIds(snap);
		expect(
			service.intent(
				created.id,
				{ intent: 'removeQueue', entryIds: all },
				{ userId: 'owner', deviceId: 'dev-1' }
			)
		).toBeNull();
	});

	it('ends with non-completed progress and reason empty when removing the current entry empties the queue', () => {
		const created = createSolo();
		service.reportRenderer(
			created.id,
			{ status: 'ready', positionSec: 0, when: now },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		advance(30_000);
		const events: Array<[string, unknown]> = [];
		hub.register({
			userId: 'owner',
			deviceId: 'dev-1',
			send: (event, data) => events.push([event, data])
		});
		writer.mockClear();
		const ended = service.intent(
			created.id,
			{ intent: 'removeQueue', entryIds: [created.queue[0]!.entryId] },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		expect(ended).toBeNull();
		expect(writer).toHaveBeenCalledWith(
			'owner',
			expect.objectContaining({
				kind: 'movie',
				fileId: 'file-1',
				positionSec: 30,
				durationSec: 100,
				completed: false
			})
		);
		expect(
			events.some(
				([event, data]) =>
					event === 'playbackGone' && (data as { reason: string }).reason === 'empty'
			)
		).toBe(true);
		expect(service.listPlaybacks('owner')).toHaveLength(0);
	});

	it('rejects a create when queue[index] does not match media', () => {
		expect(() =>
			service.createPlayback({
				userId: 'owner',
				userName: 'Owner',
				deviceId: 'dev-1',
				deviceName: 'TV',
				media: { kind: 'movie', fileId: 'a', title: 'A' },
				queue: [{ kind: 'movie', fileId: 'b', title: 'B' }],
				index: 0
			})
		).toThrow(PlaybackContextError);
	});
});

function snapshotQueueIds(snap: { queue: Array<{ entryId: string }> }): string[] {
	return snap.queue.map((entry) => entry.entryId);
}

describe('membership, handoff and visibility', () => {
	it('joins invited playbacks, passes ownership on leave and ends empty', () => {
		const created = createSolo();
		expect(service.listPlaybacks('stranger')).toHaveLength(0);
		let joinError: unknown;
		try {
			service.intent(
				created.id,
				{ intent: 'join' },
				{ userId: 'm1', userName: 'M1', deviceId: 'd-m1' }
			);
		} catch (error) {
			joinError = error;
		}
		expect(joinError).toBeInstanceOf(PlaybackContextError);
		expect(joinError).toMatchObject({ status: 403, code: 'FORBIDDEN' });
		service.intent(
			created.id,
			{ intent: 'setJoinable', joinable: true, name: 'Party' },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		expect(service.listPlaybacks('stranger')).toHaveLength(0);
		const invited = service.intent(
			created.id,
			{ intent: 'addInvite', userId: 'm1' },
			{ userId: 'owner', deviceId: 'dev-1', member: { userId: 'm1', name: 'M1' } }
		)!;
		expect(invited.invites).toEqual([{ userId: 'm1', name: 'M1' }]);
		expect(service.listPlaybacks('m1')).toHaveLength(1);
		const ownerEvents: Array<[string, unknown]> = [];
		const memberEvents: Array<[string, unknown]> = [];
		hub.register({
			userId: 'owner',
			deviceId: 'dev-1',
			send: (event, data) => ownerEvents.push([event, data])
		});
		hub.register({
			userId: 'm1',
			deviceId: 'd-m1',
			send: (event, data) => memberEvents.push([event, data])
		});
		const joined = service.intent(
			created.id,
			{ intent: 'join' },
			{ userId: 'm1', userName: 'M1', deviceId: 'd-m1' }
		)!;
		expect(joined.name).toBe('Party');
		expect(joined.members).toHaveLength(2);
		expect(joined.invites).toEqual([{ userId: 'm1', name: 'M1' }]);
		expect(
			ownerEvents.some(
				([event, data]) =>
					event === 'playback' &&
					(data as { members: Array<{ userId: string }> }).members.some(
						(member) => member.userId === 'm1'
					)
			)
		).toBe(true);
		expect(
			memberEvents.some(
				([event, data]) =>
					event === 'playback' &&
					(data as { id: string }).id === created.id &&
					(data as { members: Array<{ userId: string; role: string }> }).members.some(
						(member) => member.userId === 'm1' && member.role === 'member'
					)
			)
		).toBe(true);

		const leftOwner = service.intent(
			created.id,
			{ intent: 'leave' },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		expect(leftOwner).not.toBeNull();
		expect(leftOwner!.ownerUserId).toBe('m1');
		expect(leftOwner!.members[0]).toMatchObject({ userId: 'm1', role: 'owner' });
		expect(leftOwner!.renderers).toHaveLength(0);

		const ended = service.intent(
			created.id,
			{ intent: 'leave' },
			{ userId: 'm1', deviceId: 'd-m1' }
		);
		expect(ended).toBeNull();
		expect(service.listPlaybacks('m1')).toHaveLength(0);
	});

	it('lets a joined member attach their own renderer and leave without ending the owner playback', () => {
		const created = createSolo();
		service.intent(
			created.id,
			{ intent: 'setJoinable', joinable: true, name: 'Party' },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		service.intent(
			created.id,
			{ intent: 'addInvite', userId: 'm1' },
			{ userId: 'owner', deviceId: 'dev-1', member: { userId: 'm1', name: 'M1' } }
		);
		service.intent(
			created.id,
			{ intent: 'join' },
			{ userId: 'm1', userName: 'M1', deviceId: 'dev-m1' }
		);
		const attached = service.intent(
			created.id,
			{ intent: 'attachRenderer', deviceId: 'dev-m1' },
			{ userId: 'm1', deviceId: 'dev-m1', targetDeviceName: 'Phone' }
		)!;
		expect(attached.crowd).toBe(true);
		expect(attached.renderers.map((renderer) => renderer.deviceId)).toEqual(['dev-1', 'dev-m1']);
		expect(attached.renderers.every((renderer) => !renderer.ready)).toBe(true);

		const left = service.intent(
			created.id,
			{ intent: 'leave' },
			{ userId: 'm1', deviceId: 'dev-m1' }
		);
		expect(left).not.toBeNull();
		expect(left!.members.map((member) => member.userId)).toEqual(['owner']);
		expect(left!.members[0]).toMatchObject({ userId: 'owner', role: 'owner' });
		expect(left!.renderers.map((renderer) => renderer.deviceId)).toEqual(['dev-1']);
		const ownerView = service.getPlayback('owner', created.id);
		expect(ownerView.id).toBe(created.id);
		expect(ownerView.ownerUserId).toBe('owner');
	});

	it('waits for both renderers after a second user joins and attaches their own device, then plays on both ready reports', () => {
		const created = createSolo();
		service.intent(
			created.id,
			{ intent: 'setJoinable', joinable: true, name: 'Party' },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		service.intent(
			created.id,
			{ intent: 'addInvite', userId: 'm1' },
			{ userId: 'owner', deviceId: 'dev-1', member: { userId: 'm1', name: 'M1' } }
		);
		const joined = service.intent(
			created.id,
			{ intent: 'join' },
			{ userId: 'm1', userName: 'M1', deviceId: 'dev-m1' }
		)!;
		expect(joined.members.map((member) => member.userId)).toEqual(['owner', 'm1']);

		const attached = service.intent(
			created.id,
			{ intent: 'attachRenderer', deviceId: 'dev-m1' },
			{ userId: 'm1', deviceId: 'dev-m1', targetDeviceName: 'Phone' }
		)!;
		expect(attached).toMatchObject({ state: 'waiting', waitingReason: 'load', crowd: true });
		expect(attached.renderers).toMatchObject([
			{ deviceId: 'dev-1', ready: false },
			{ deviceId: 'dev-m1', ready: false }
		]);

		const firstReady = service.reportRenderer(
			created.id,
			{ status: 'ready', positionSec: 0, when: now, isPlaying: false },
			{ userId: 'owner', deviceId: 'dev-1' }
		)!;
		expect(firstReady).toMatchObject({ state: 'waiting', waitingReason: 'load' });
		expect(firstReady.renderers).toMatchObject([
			{ deviceId: 'dev-1', ready: true },
			{ deviceId: 'dev-m1', ready: false }
		]);

		const bothReady = service.reportRenderer(
			created.id,
			{ status: 'ready', positionSec: 0, when: now, isPlaying: false },
			{ userId: 'm1', deviceId: 'dev-m1' }
		)!;
		expect(bothReady.state).toBe('playing');
		expect(bothReady.anchorAt).toBe(now + 1000);
		expect(bothReady.renderers).toMatchObject([
			{ deviceId: 'dev-1', ready: true },
			{ deviceId: 'dev-m1', ready: true }
		]);
	});

	it('adds and removes members with owner-only checks, user existence and watcher progress', () => {
		const created = createSolo();
		expect(() =>
			service.intent(
				created.id,
				{ intent: 'addMember', userId: 'm2' },
				{ userId: 'owner', deviceId: 'dev-1' }
			)
		).toThrow(/User not found/);
		service.intent(
			created.id,
			{ intent: 'addMember', userId: 'm1' },
			{ userId: 'owner', deviceId: 'dev-1', member: { userId: 'm1', name: 'Member One' } }
		);
		service.intent(
			created.id,
			{ intent: 'addMember', userId: 'm2' },
			{ userId: 'owner', deviceId: 'dev-1', member: { userId: 'm2', name: 'Member Two' } }
		);
		expect(() =>
			service.intent(
				created.id,
				{ intent: 'addMember', userId: 'm3' },
				{ userId: 'm1', deviceId: 'd-m1', member: { userId: 'm3', name: 'M3' } }
			)
		).toThrow(/owner/);

		// Member one attaches their own device; member two only follows as controller.
		service.intent(
			created.id,
			{ intent: 'attachRenderer', deviceId: 'dev-m1' },
			{ userId: 'm1', deviceId: 'dev-m1', targetDeviceName: 'Phone' }
		);
		service.reportRenderer(
			created.id,
			{ status: 'ready', positionSec: 0, when: now },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		service.reportRenderer(
			created.id,
			{ status: 'ready', positionSec: 0, when: now },
			{ userId: 'm1', deviceId: 'dev-m1' }
		);
		advance(5000);
		writer.mockClear();
		service.intent(created.id, { intent: 'pause' }, { userId: 'owner', deviceId: 'dev-1' });
		const watchedUsers = new Set(writer.mock.calls.map((call) => call[0]));
		expect(watchedUsers).toEqual(new Set(['owner', 'm1']));

		const removed = service.intent(
			created.id,
			{ intent: 'removeMember', userId: 'm1' },
			{ userId: 'owner', deviceId: 'dev-1' }
		)!;
		expect(removed.members.map((m) => m.userId)).toEqual(['owner', 'm2']);
		expect(removed.renderers.map((r) => r.deviceId)).toEqual(['dev-1']);

		service.intent(
			created.id,
			{ intent: 'attachRenderer', deviceId: 'dev-m2' },
			{ userId: 'm2', deviceId: 'dev-m2', targetDeviceName: 'Tablet' }
		);
		service.intent(
			created.id,
			{ intent: 'removeMember', userId: 'owner' },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		expect(service.getPlayback('m2', created.id).ownerUserId).toBe('m2');
	});

	it('removes a member and their invite, notifies the removed user and blocks rejoin until re-invited', () => {
		const created = createSolo();
		service.intent(
			created.id,
			{ intent: 'setJoinable', joinable: true, name: 'Party' },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		service.intent(
			created.id,
			{ intent: 'addInvite', userId: 'm1' },
			{ userId: 'owner', deviceId: 'dev-1', member: { userId: 'm1', name: 'M1' } }
		);
		service.intent(
			created.id,
			{ intent: 'join' },
			{ userId: 'm1', userName: 'M1', deviceId: 'dev-m1' }
		);
		service.intent(
			created.id,
			{ intent: 'addMember', userId: 'm2' },
			{ userId: 'owner', deviceId: 'dev-1', member: { userId: 'm2', name: 'M2' } }
		);
		const ownerEvents = listen('owner', 'dev-1');
		const removedEvents = listen('m1', 'dev-m1');
		const remainingEvents = listen('m2', 'dev-m2');
		const snapshot = service.intent(
			created.id,
			{ intent: 'removeMember', userId: 'm1' },
			{ userId: 'owner', deviceId: 'dev-1' }
		)!;
		expect(snapshot.members.map((member) => member.userId)).toEqual(['owner', 'm2']);
		expect(snapshot.invites).toEqual([]);
		expect(eventsOf(removedEvents, 'playbackGone')).toEqual([{ id: created.id, reason: 'empty' }]);
		expect(eventsOf(removedEvents, 'playback')).toEqual([]);
		expect(eventsOf(ownerEvents, 'playback')).toHaveLength(1);
		expect(eventsOf(remainingEvents, 'playback')).toHaveLength(1);
		expect(service.listPlaybacks('m1')).toHaveLength(0);
		expect(catchError(() => service.getPlayback('m1', created.id))).toMatchObject({
			status: 403,
			code: 'FORBIDDEN'
		});
		expect(
			catchError(() =>
				service.intent(
					created.id,
					{ intent: 'join' },
					{ userId: 'm1', userName: 'M1', deviceId: 'dev-m1' }
				)
			)
		).toMatchObject({ status: 403, code: 'FORBIDDEN', message: 'Not invited to this playback' });
		service.intent(created.id, { intent: 'pause' }, { userId: 'owner', deviceId: 'dev-1' });
		expect(eventsOf(removedEvents, 'playback')).toEqual([]);
		service.intent(
			created.id,
			{ intent: 'addInvite', userId: 'm1' },
			{ userId: 'owner', deviceId: 'dev-1', member: { userId: 'm1', name: 'M1' } }
		);
		const rejoined = service.intent(
			created.id,
			{ intent: 'join' },
			{ userId: 'm1', userName: 'M1', deviceId: 'dev-m1' }
		)!;
		expect(rejoined.members.map((member) => member.userId)).toEqual(['owner', 'm2', 'm1']);
	});

	it('ends the playback as empty when removing a member drops the last renderer', () => {
		const created = createSolo();
		service.intent(
			created.id,
			{ intent: 'setJoinable', joinable: true, name: 'Party' },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		service.intent(
			created.id,
			{ intent: 'addInvite', userId: 'm3' },
			{ userId: 'owner', deviceId: 'dev-1', member: { userId: 'm3', name: 'M3' } }
		);
		service.intent(
			created.id,
			{ intent: 'addMember', userId: 'm1' },
			{ userId: 'owner', deviceId: 'dev-1', member: { userId: 'm1', name: 'M1' } }
		);
		service.intent(
			created.id,
			{ intent: 'attachRenderer', deviceId: 'dev-m1' },
			{ userId: 'm1', deviceId: 'dev-m1', targetDeviceName: 'Phone' }
		);
		service.intent(
			created.id,
			{ intent: 'detachRenderer', deviceId: 'dev-1' },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		const ownerEvents = listen('owner', 'dev-1');
		const removedEvents = listen('m1', 'dev-m1');
		const inviteeEvents = listen('m3', 'dev-m3');
		const ended = service.intent(
			created.id,
			{ intent: 'removeMember', userId: 'm1' },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		expect(ended).toBeNull();
		const gone = { id: created.id, reason: 'empty' };
		expect(eventsOf(ownerEvents, 'playbackGone')).toEqual([gone]);
		expect(eventsOf(removedEvents, 'playbackGone')).toEqual([gone]);
		expect(eventsOf(inviteeEvents, 'playbackGone')).toEqual([gone]);
		expect(eventsOf(removedEvents, 'playback')).toEqual([]);
		expect(service.listPlaybacks('owner')).toHaveLength(0);
		expect(catchError(() => service.getPlayback('owner', created.id))).toMatchObject({
			status: 404,
			code: 'NOT_FOUND'
		});
	});

	it('removes a rendering member while both render, keeping the owner renderer and playing state', () => {
		const created = createSolo();
		service.intent(
			created.id,
			{ intent: 'setJoinable', joinable: true, name: 'Party' },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		service.intent(
			created.id,
			{ intent: 'addInvite', userId: 'm1' },
			{ userId: 'owner', deviceId: 'dev-1', member: { userId: 'm1', name: 'M1' } }
		);
		service.intent(
			created.id,
			{ intent: 'join' },
			{ userId: 'm1', userName: 'M1', deviceId: 'dev-m1' }
		);
		service.intent(
			created.id,
			{ intent: 'attachRenderer', deviceId: 'dev-m1' },
			{ userId: 'm1', deviceId: 'dev-m1', targetDeviceName: 'Phone' }
		);
		const when = now;
		service.reportRenderer(
			created.id,
			{ status: 'ready', positionSec: 0, when, isPlaying: false },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		const playing = service.reportRenderer(
			created.id,
			{ status: 'ready', positionSec: 0, when, isPlaying: false },
			{ userId: 'm1', deviceId: 'dev-m1' }
		)!;
		expect(playing.state).toBe('playing');
		expect(playing.crowd).toBe(true);
		advance(2000);
		const snapshot = service.intent(
			created.id,
			{ intent: 'removeMember', userId: 'm1' },
			{ userId: 'owner', deviceId: 'dev-1' }
		)!;
		expect(snapshot.state).toBe('playing');
		expect(snapshot.crowd).toBe(false);
		expect(snapshot.renderers.map((renderer) => renderer.deviceId)).toEqual(['dev-1']);
		expect(snapshot.members.map((member) => member.userId)).toEqual(['owner']);
		expect(snapshot.invites).toEqual([]);
		expect(service.getPlayback('owner', created.id).state).toBe('playing');
	});

	it('finishes a wait caused by the removed member and clears crowd on the remaining renderer', () => {
		const created = createSolo();
		service.intent(
			created.id,
			{ intent: 'addMember', userId: 'm1' },
			{ userId: 'owner', deviceId: 'dev-1', member: { userId: 'm1', name: 'M1' } }
		);
		service.intent(
			created.id,
			{ intent: 'attachRenderer', deviceId: 'dev-m1' },
			{ userId: 'm1', deviceId: 'dev-m1', targetDeviceName: 'Phone' }
		);
		service.reportRenderer(
			created.id,
			{ status: 'ready', positionSec: 0, when: now, isPlaying: false },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		expect(service.getPlayback('owner', created.id)).toMatchObject({
			state: 'waiting',
			waitingReason: 'load',
			crowd: true
		});
		const removedEvents = listen('m1', 'dev-m1');
		const snapshot = service.intent(
			created.id,
			{ intent: 'removeMember', userId: 'm1' },
			{ userId: 'owner', deviceId: 'dev-1' }
		)!;
		expect(snapshot).toMatchObject({ state: 'playing', waitingReason: null, crowd: false });
		expect(snapshot.renderers.map((renderer) => renderer.deviceId)).toEqual(['dev-1']);
		expect(eventsOf(removedEvents, 'playbackGone')).toEqual([{ id: created.id, reason: 'empty' }]);
	});

	it('rejects non-owner removeMember and treats removing a non-member as a no-op', () => {
		const created = createSolo();
		service.intent(
			created.id,
			{ intent: 'setJoinable', joinable: true, name: 'Party' },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		service.intent(
			created.id,
			{ intent: 'addInvite', userId: 'm3' },
			{ userId: 'owner', deviceId: 'dev-1', member: { userId: 'm3', name: 'M3' } }
		);
		service.intent(
			created.id,
			{ intent: 'addMember', userId: 'm1' },
			{ userId: 'owner', deviceId: 'dev-1', member: { userId: 'm1', name: 'M1' } }
		);
		expect(
			catchError(() =>
				service.intent(
					created.id,
					{ intent: 'removeMember', userId: 'owner' },
					{ userId: 'm1', deviceId: 'dev-m1' }
				)
			)
		).toMatchObject({
			status: 403,
			code: 'FORBIDDEN',
			message: 'Only the owner can remove members'
		});
		const ownerEvents = listen('owner', 'dev-1');
		const memberEvents = listen('m1', 'dev-m1');
		const inviteeEvents = listen('m3', 'dev-m3');
		const before = service.getPlayback('owner', created.id);
		const noop = service.intent(
			created.id,
			{ intent: 'removeMember', userId: 'm3' },
			{ userId: 'owner', deviceId: 'dev-1' }
		)!;
		expect(noop.revision).toBe(before.revision);
		expect(noop.members).toEqual(before.members);
		expect(noop.invites).toEqual(before.invites);
		expect(ownerEvents).toEqual([]);
		expect(memberEvents).toEqual([]);
		expect(inviteeEvents).toEqual([]);
	});

	it('passes ownership and notifies the removed owner when the playback continues', () => {
		const created = createSolo();
		service.intent(
			created.id,
			{ intent: 'addMember', userId: 'm1' },
			{ userId: 'owner', deviceId: 'dev-1', member: { userId: 'm1', name: 'M1' } }
		);
		service.intent(
			created.id,
			{ intent: 'addMember', userId: 'm2' },
			{ userId: 'owner', deviceId: 'dev-1', member: { userId: 'm2', name: 'M2' } }
		);
		service.intent(
			created.id,
			{ intent: 'attachRenderer', deviceId: 'dev-m1' },
			{ userId: 'm1', deviceId: 'dev-m1', targetDeviceName: 'Phone' }
		);
		const ownerEvents = listen('owner', 'dev-1');
		const memberEvents = listen('m1', 'dev-m1');
		const otherEvents = listen('m2', 'dev-m2');
		const snapshot = service.intent(
			created.id,
			{ intent: 'removeMember', userId: 'owner' },
			{ userId: 'owner', deviceId: 'dev-1' }
		)!;
		expect(snapshot.ownerUserId).toBe('m1');
		expect(snapshot.members).toEqual([
			{ userId: 'm1', name: 'M1', role: 'owner' },
			{ userId: 'm2', name: 'M2', role: 'member' }
		]);
		expect(snapshot.renderers.map((renderer) => renderer.deviceId)).toEqual(['dev-m1']);
		expect(eventsOf(ownerEvents, 'playbackGone')).toEqual([{ id: created.id, reason: 'empty' }]);
		expect(eventsOf(ownerEvents, 'playback')).toEqual([]);
		expect(eventsOf(memberEvents, 'playback')).toHaveLength(1);
		expect(eventsOf(otherEvents, 'playback')).toHaveLength(1);
		expect(service.listPlaybacks('owner')).toHaveLength(0);
		expect(catchError(() => service.getPlayback('owner', created.id))).toMatchObject({
			status: 403,
			code: 'FORBIDDEN'
		});
	});

	it('keeps joinable parties invisible and unjoinable to non-invited users', () => {
		const created = createSolo();
		service.intent(
			created.id,
			{ intent: 'setJoinable', joinable: true, name: 'Private Party' },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		expect(service.listPlaybacks('stranger')).toHaveLength(0);
		expect(catchError(() => service.getPlayback('stranger', created.id))).toMatchObject({
			status: 403,
			code: 'FORBIDDEN',
			message: 'Not a member of this playback'
		});
		expect(
			catchError(() =>
				service.intent(
					created.id,
					{ intent: 'join' },
					{ userId: 'stranger', userName: 'Stranger', deviceId: 'd-stranger' }
				)
			)
		).toMatchObject({
			status: 403,
			code: 'FORBIDDEN',
			message: 'Not invited to this playback'
		});
	});

	it('lets invited users see, open and join an open party, and keeps the invite after join and leave', () => {
		const created = createSolo();
		service.intent(
			created.id,
			{ intent: 'setJoinable', joinable: true, name: 'Private Party' },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		const invited = service.intent(
			created.id,
			{ intent: 'addInvite', userId: 'm3' },
			{ userId: 'owner', deviceId: 'dev-1', member: { userId: 'm3', name: 'M3' } }
		)!;
		expect(invited.invites).toEqual([{ userId: 'm3', name: 'M3' }]);

		const listed = service.listPlaybacks('m3');
		expect(listed.map((playback) => playback.id)).toEqual([created.id]);
		expect(listed[0]!.invites).toEqual([{ userId: 'm3', name: 'M3' }]);
		expect(service.getPlayback('m3', created.id).invites).toEqual([{ userId: 'm3', name: 'M3' }]);

		const joined = service.intent(
			created.id,
			{ intent: 'join' },
			{ userId: 'm3', userName: 'M3', deviceId: 'dev-m3' }
		)!;
		expect(joined.members.map((member) => member.userId)).toEqual(['owner', 'm3']);
		expect(joined.invites).toEqual([{ userId: 'm3', name: 'M3' }]);

		const left = service.intent(
			created.id,
			{ intent: 'leave' },
			{ userId: 'm3', deviceId: 'dev-m3' }
		)!;
		expect(left.members.map((member) => member.userId)).toEqual(['owner']);
		expect(left.invites).toEqual([{ userId: 'm3', name: 'M3' }]);
		expect(service.getPlayback('m3', created.id).invites).toEqual([{ userId: 'm3', name: 'M3' }]);

		const rejoined = service.intent(
			created.id,
			{ intent: 'join' },
			{ userId: 'm3', userName: 'M3', deviceId: 'dev-m3' }
		)!;
		expect(rejoined.members.map((member) => member.userId)).toEqual(['owner', 'm3']);
	});

	it('hides an open party from invited non-members when it closes and keeps members seeing it', () => {
		const created = createSolo();
		service.intent(
			created.id,
			{ intent: 'setJoinable', joinable: true, name: 'Party' },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		service.intent(
			created.id,
			{ intent: 'addInvite', userId: 'm3' },
			{ userId: 'owner', deviceId: 'dev-1', member: { userId: 'm3', name: 'M3' } }
		);
		service.intent(
			created.id,
			{ intent: 'addInvite', userId: 'm4' },
			{ userId: 'owner', deviceId: 'dev-1', member: { userId: 'm4', name: 'M4' } }
		);
		service.intent(
			created.id,
			{ intent: 'join' },
			{ userId: 'm4', userName: 'M4', deviceId: 'dev-m4' }
		);

		service.intent(
			created.id,
			{ intent: 'setJoinable', joinable: false },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		expect(service.listPlaybacks('m3')).toHaveLength(0);
		expect(catchError(() => service.getPlayback('m3', created.id))).toMatchObject({
			status: 403,
			code: 'FORBIDDEN'
		});
		expect(
			catchError(() =>
				service.intent(
					created.id,
					{ intent: 'join' },
					{ userId: 'm3', userName: 'M3', deviceId: 'dev-m3' }
				)
			)
		).toMatchObject({
			status: 403,
			code: 'FORBIDDEN',
			message: 'Playback is not joinable'
		});
		expect(service.listPlaybacks('owner').map((playback) => playback.id)).toEqual([created.id]);
		expect(service.listPlaybacks('m4').map((playback) => playback.id)).toEqual([created.id]);
	});

	it('sends playback snapshots to invitees of an open party and never to strangers', () => {
		const created = createSolo();
		service.intent(
			created.id,
			{ intent: 'setJoinable', joinable: true, name: 'Party' },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		const inviteeEvents = listen('m3', 'dev-m3');
		const strangerEvents = listen('stranger', 'dev-stranger');
		service.intent(
			created.id,
			{ intent: 'addInvite', userId: 'm3' },
			{ userId: 'owner', deviceId: 'dev-1', member: { userId: 'm3', name: 'M3' } }
		);
		const inviteSnapshots = eventsOf(inviteeEvents, 'playback') as Array<{
			id: string;
			joinable: boolean;
			invites: Array<{ userId: string; name: string }>;
		}>;
		expect(inviteSnapshots).toHaveLength(1);
		expect(inviteSnapshots[0]).toMatchObject({ id: created.id, joinable: true });
		expect(inviteSnapshots[0]!.invites).toEqual([{ userId: 'm3', name: 'M3' }]);
		expect(strangerEvents).toEqual([]);

		advance(5000);
		const paused = service.intent(
			created.id,
			{ intent: 'pause' },
			{ userId: 'owner', deviceId: 'dev-1' }
		)!;
		const afterPause = eventsOf(inviteeEvents, 'playback') as Array<{
			id: string;
			state: string;
			revision: number;
		}>;
		expect(afterPause).toHaveLength(2);
		expect(afterPause[1]).toMatchObject({
			id: created.id,
			state: paused.state,
			revision: paused.revision
		});
		expect(eventsOf(strangerEvents, 'playback')).toEqual([]);
	});

	it('holds invitee snapshots while the party is closed and delivers them when it opens', () => {
		const created = createSolo();
		const inviteeEvents = listen('m3', 'dev-m3');
		service.intent(
			created.id,
			{ intent: 'addInvite', userId: 'm3' },
			{ userId: 'owner', deviceId: 'dev-1', member: { userId: 'm3', name: 'M3' } }
		);
		expect(inviteeEvents).toEqual([]);
		service.intent(
			created.id,
			{ intent: 'setJoinable', joinable: true, name: 'Party' },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		const snapshots = eventsOf(inviteeEvents, 'playback') as Array<{
			id: string;
			joinable: boolean;
			invites: Array<{ userId: string; name: string }>;
		}>;
		expect(snapshots).toHaveLength(1);
		expect(snapshots[0]).toMatchObject({ id: created.id, joinable: true });
		expect(snapshots[0]!.invites).toEqual([{ userId: 'm3', name: 'M3' }]);
	});

	it('sends playbackGone to an uninvited non-member and keeps members receiving', () => {
		const created = createSolo();
		service.intent(
			created.id,
			{ intent: 'setJoinable', joinable: true, name: 'Party' },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		service.intent(
			created.id,
			{ intent: 'addInvite', userId: 'm3' },
			{ userId: 'owner', deviceId: 'dev-1', member: { userId: 'm3', name: 'M3' } }
		);
		const inviteeEvents = listen('m3', 'dev-m3');
		service.intent(
			created.id,
			{ intent: 'removeInvite', userId: 'm3' },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		expect(eventsOf(inviteeEvents, 'playbackGone')).toEqual([{ id: created.id, reason: 'empty' }]);
		const afterRemoval = inviteeEvents.length;
		service.intent(created.id, { intent: 'pause' }, { userId: 'owner', deviceId: 'dev-1' });
		expect(inviteeEvents).toHaveLength(afterRemoval);
		expect(eventsOf(inviteeEvents, 'playback')).toEqual([]);

		// A member's invite entry removal sends no gone and leaves membership intact.
		service.intent(
			created.id,
			{ intent: 'addInvite', userId: 'm4' },
			{ userId: 'owner', deviceId: 'dev-1', member: { userId: 'm4', name: 'M4' } }
		);
		service.intent(
			created.id,
			{ intent: 'join' },
			{ userId: 'm4', userName: 'M4', deviceId: 'dev-m4' }
		);
		const memberEvents = listen('m4', 'dev-m4');
		service.intent(
			created.id,
			{ intent: 'removeInvite', userId: 'm4' },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		expect(eventsOf(memberEvents, 'playbackGone')).toEqual([]);
		expect(eventsOf(memberEvents, 'playback')).toHaveLength(1);
		expect(service.getPlayback('m4', created.id).members.map((member) => member.userId)).toEqual([
			'owner',
			'm4'
		]);
		service.intent(created.id, { intent: 'unpause' }, { userId: 'owner', deviceId: 'dev-1' });
		expect(eventsOf(memberEvents, 'playback')).toHaveLength(2);
	});

	it('sends playbackGone to invited non-members when a party closes and snapshots when it reopens', () => {
		const created = createSolo();
		service.intent(
			created.id,
			{ intent: 'setJoinable', joinable: true, name: 'Party' },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		service.intent(
			created.id,
			{ intent: 'addInvite', userId: 'm3' },
			{ userId: 'owner', deviceId: 'dev-1', member: { userId: 'm3', name: 'M3' } }
		);
		service.intent(
			created.id,
			{ intent: 'addInvite', userId: 'm4' },
			{ userId: 'owner', deviceId: 'dev-1', member: { userId: 'm4', name: 'M4' } }
		);
		service.intent(
			created.id,
			{ intent: 'join' },
			{ userId: 'm4', userName: 'M4', deviceId: 'dev-m4' }
		);
		const ownerEvents = listen('owner', 'dev-1');
		const inviteeEvents = listen('m3', 'dev-m3');
		const memberEvents = listen('m4', 'dev-m4');
		service.intent(
			created.id,
			{ intent: 'setJoinable', joinable: false },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		expect(eventsOf(inviteeEvents, 'playbackGone')).toEqual([{ id: created.id, reason: 'empty' }]);
		expect(eventsOf(inviteeEvents, 'playback')).toEqual([]);
		expect(eventsOf(memberEvents, 'playbackGone')).toEqual([]);
		expect(eventsOf(memberEvents, 'playback')).toHaveLength(1);
		expect(eventsOf(ownerEvents, 'playbackGone')).toEqual([]);
		expect(eventsOf(ownerEvents, 'playback')).toHaveLength(1);

		// Renaming a closed party sends no further gone events to invitees.
		service.intent(
			created.id,
			{ intent: 'setJoinable', joinable: false, name: 'Renamed' },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		expect(eventsOf(inviteeEvents, 'playbackGone')).toHaveLength(1);
		expect(eventsOf(inviteeEvents, 'playback')).toEqual([]);

		service.intent(
			created.id,
			{ intent: 'setJoinable', joinable: true },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		const reopened = eventsOf(inviteeEvents, 'playback') as Array<{
			id: string;
			joinable: boolean;
		}>;
		expect(reopened).toHaveLength(1);
		expect(reopened[0]).toMatchObject({ id: created.id, joinable: true });
		expect(eventsOf(inviteeEvents, 'playbackGone')).toHaveLength(1);
	});

	it('sends playbackGone to open invitees as well as members when a playback ends', () => {
		const stopped = createSolo();
		service.intent(
			stopped.id,
			{ intent: 'setJoinable', joinable: true, name: 'Party' },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		service.intent(
			stopped.id,
			{ intent: 'addInvite', userId: 'm3' },
			{ userId: 'owner', deviceId: 'dev-1', member: { userId: 'm3', name: 'M3' } }
		);
		const stoppedOwner = listen('owner', 'dev-1');
		const stoppedInvitee = listen('m3', 'dev-m3');
		service.intent(stopped.id, { intent: 'stop' }, { userId: 'owner', deviceId: 'dev-1' });
		expect(eventsOf(stoppedInvitee, 'playbackGone')).toEqual([
			{ id: stopped.id, reason: 'stopped' }
		]);
		expect(eventsOf(stoppedOwner, 'playbackGone')).toEqual([{ id: stopped.id, reason: 'stopped' }]);

		hub.reset();
		const failed = createSolo();
		service.intent(
			failed.id,
			{ intent: 'setJoinable', joinable: true, name: 'Party' },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		service.intent(
			failed.id,
			{ intent: 'addInvite', userId: 'm5' },
			{ userId: 'owner', deviceId: 'dev-1', member: { userId: 'm5', name: 'M5' } }
		);
		const failedOwner = listen('owner', 'dev-1');
		const failedInvitee = listen('m5', 'dev-m5');
		service.reportRenderer(
			failed.id,
			{ status: 'failed', error: 'decoder died' },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		expect(eventsOf(failedInvitee, 'playbackGone')).toEqual([
			{ id: failed.id, reason: 'failed', error: 'decoder died' }
		]);
		expect(eventsOf(failedOwner, 'playbackGone')).toEqual([
			{ id: failed.id, reason: 'failed', error: 'decoder died' }
		]);

		hub.reset();
		const emptied = createSolo();
		service.intent(
			emptied.id,
			{ intent: 'setJoinable', joinable: true, name: 'Party' },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		service.intent(
			emptied.id,
			{ intent: 'addInvite', userId: 'm6' },
			{ userId: 'owner', deviceId: 'dev-1', member: { userId: 'm6', name: 'M6' } }
		);
		const emptiedInvitee = listen('m6', 'dev-m6');
		const emptiedOwner = listen('owner', 'dev-1');
		service.intent(emptied.id, { intent: 'leave' }, { userId: 'owner', deviceId: 'dev-1' });
		expect(eventsOf(emptiedInvitee, 'playbackGone')).toEqual([{ id: emptied.id, reason: 'empty' }]);
		expect(eventsOf(emptiedOwner, 'playbackGone')).toEqual([{ id: emptied.id, reason: 'empty' }]);
	});

	it('keeps an invited user who joins as a member when their invite entry is removed later', () => {
		const created = createSolo();
		service.intent(
			created.id,
			{ intent: 'setJoinable', joinable: true, name: 'Party' },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		service.intent(
			created.id,
			{ intent: 'addInvite', userId: 'm3' },
			{ userId: 'owner', deviceId: 'dev-1', member: { userId: 'm3', name: 'M3' } }
		);
		const joined = service.intent(
			created.id,
			{ intent: 'join' },
			{ userId: 'm3', userName: 'M3', deviceId: 'dev-m3' }
		)!;
		expect(joined.members.map((member) => member.userId)).toEqual(['owner', 'm3']);
		const memberEvents = listen('m3', 'dev-m3');
		service.intent(
			created.id,
			{ intent: 'removeInvite', userId: 'm3' },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		expect(eventsOf(memberEvents, 'playbackGone')).toEqual([]);
		expect(eventsOf(memberEvents, 'playback')).toHaveLength(1);
		service.intent(created.id, { intent: 'pause' }, { userId: 'owner', deviceId: 'dev-1' });
		expect(eventsOf(memberEvents, 'playback')).toHaveLength(2);
		expect(service.getPlayback('m3', created.id).members.map((member) => member.userId)).toEqual([
			'owner',
			'm3'
		]);
	});

	it('lets the owner invite and uninvite with owner-only checks, user existence and no-ops', () => {
		const created = createSolo();
		service.intent(
			created.id,
			{ intent: 'setJoinable', joinable: true, name: 'Party' },
			{ userId: 'owner', deviceId: 'dev-1' }
		);

		expect(
			catchError(() =>
				service.intent(
					created.id,
					{ intent: 'addInvite', userId: 'm3' },
					{ userId: 'owner', deviceId: 'dev-1' }
				)
			)
		).toMatchObject({ status: 404, code: 'USER_NOT_FOUND' });

		service.intent(
			created.id,
			{ intent: 'addInvite', userId: 'm1' },
			{ userId: 'owner', deviceId: 'dev-1', member: { userId: 'm1', name: 'M1' } }
		);
		expect(
			catchError(() =>
				service.intent(
					created.id,
					{ intent: 'addInvite', userId: 'm3' },
					{ userId: 'm1', deviceId: 'd-m1', member: { userId: 'm3', name: 'M3' } }
				)
			)
		).toMatchObject({ status: 403, code: 'FORBIDDEN' });
		expect(
			catchError(() =>
				service.intent(
					created.id,
					{ intent: 'removeInvite', userId: 'm1' },
					{ userId: 'm1', deviceId: 'd-m1' }
				)
			)
		).toMatchObject({ status: 403, code: 'FORBIDDEN' });

		const selfInvite = service.intent(
			created.id,
			{ intent: 'addInvite', userId: 'owner' },
			{ userId: 'owner', deviceId: 'dev-1', member: { userId: 'owner', name: 'Owner' } }
		)!;
		expect(selfInvite.invites).toEqual([{ userId: 'm1', name: 'M1' }]);
		expect(selfInvite.revision).toBe(service.getPlayback('owner', created.id).revision);

		service.intent(
			created.id,
			{ intent: 'addMember', userId: 'm2' },
			{ userId: 'owner', deviceId: 'dev-1', member: { userId: 'm2', name: 'M2' } }
		);
		const memberInvite = service.intent(
			created.id,
			{ intent: 'addInvite', userId: 'm2' },
			{ userId: 'owner', deviceId: 'dev-1', member: { userId: 'm2', name: 'M2' } }
		)!;
		expect(memberInvite.invites).toEqual([{ userId: 'm1', name: 'M1' }]);
		const settledRevision = memberInvite.revision;

		const duplicateInvite = service.intent(
			created.id,
			{ intent: 'addInvite', userId: 'm1' },
			{ userId: 'owner', deviceId: 'dev-1', member: { userId: 'm1', name: 'M1' } }
		)!;
		expect(duplicateInvite.invites).toEqual([{ userId: 'm1', name: 'M1' }]);
		expect(duplicateInvite.revision).toBe(settledRevision);

		const noopRemove = service.intent(
			created.id,
			{ intent: 'removeInvite', userId: 'nobody' },
			{ userId: 'owner', deviceId: 'dev-1' }
		)!;
		expect(noopRemove.revision).toBe(settledRevision);

		// An invited user who joined keeps membership after uninvite.
		service.intent(
			created.id,
			{ intent: 'join' },
			{ userId: 'm1', userName: 'M1', deviceId: 'dev-m1' }
		);
		const uninvited = service.intent(
			created.id,
			{ intent: 'removeInvite', userId: 'm1' },
			{ userId: 'owner', deviceId: 'dev-1' }
		)!;
		expect(uninvited.invites).toEqual([]);
		expect(uninvited.members.map((member) => member.userId)).toEqual(['owner', 'm2', 'm1']);
		expect(service.getPlayback('m1', created.id).id).toBe(created.id);

		// An uninvited non-member loses access immediately.
		service.intent(
			created.id,
			{ intent: 'addInvite', userId: 'm3' },
			{ userId: 'owner', deviceId: 'dev-1', member: { userId: 'm3', name: 'M3' } }
		);
		expect(service.listPlaybacks('m3')).toHaveLength(1);
		service.intent(
			created.id,
			{ intent: 'removeInvite', userId: 'm3' },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		expect(service.listPlaybacks('m3')).toHaveLength(0);
		expect(catchError(() => service.getPlayback('m3', created.id))).toMatchObject({
			status: 403,
			code: 'FORBIDDEN'
		});
	});

	it('requires the caller device to be a renderer for reports and enforces detach ownership', () => {
		const created = createSolo();
		expect(() =>
			service.reportRenderer(
				created.id,
				{ status: 'ready' },
				{ userId: 'owner', deviceId: 'other' }
			)
		).toThrow(PlaybackContextError);
		service.intent(
			created.id,
			{ intent: 'addMember', userId: 'm1' },
			{ userId: 'owner', deviceId: 'dev-1', member: { userId: 'm1', name: 'M1' } }
		);
		service.intent(
			created.id,
			{ intent: 'attachRenderer', deviceId: 'dev-m1' },
			{ userId: 'm1', deviceId: 'dev-m1', targetDeviceName: 'Phone' }
		);
		expect(() =>
			service.intent(
				created.id,
				{ intent: 'detachRenderer', deviceId: 'dev-1' },
				{ userId: 'm1', deviceId: 'dev-m1' }
			)
		).toThrow(/owner/);
		const detached = service.intent(
			created.id,
			{ intent: 'detachRenderer' },
			{ userId: 'm1', deviceId: 'dev-m1' }
		)!;
		expect(detached.renderers.map((r) => r.deviceId)).toEqual(['dev-1']);
	});

	it('ignores stale entry reports and clamps ping and stores a missing duration', () => {
		const created = createSolo({
			media: { kind: 'movie', fileId: 'file-1', title: 'Movie One' }
		});
		const stale = service.reportRenderer(
			created.id,
			{ status: 'ready', positionSec: 50, entryId: 'old-entry' },
			{ userId: 'owner', deviceId: 'dev-1' }
		)!;
		expect(stale.state).toBe('waiting');
		expect(stale.renderers[0]!.ready).toBe(false);
		const pinged = service.reportRenderer(
			created.id,
			{ status: 'buffering', pingMs: 99_999, durationSec: 120 },
			{ userId: 'owner', deviceId: 'dev-1' }
		)!;
		expect(pinged.renderers[0]!.pingMs).toBe(10_000);
		expect(pinged.media.durationSec).toBe(120);
	});
});

describe('sweeper and orphan end', () => {
	it('ends an orphaned playback after 90 s without an online renderer and writes progress', () => {
		const created = createSolo();
		service.reportRenderer(
			created.id,
			{ status: 'ready', positionSec: 0, when: now },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		advance(30_000);
		service.sweep();
		expect(service.listPlaybacks('owner')).toHaveLength(1);
		advance(66_000);
		writer.mockClear();
		service.sweep();
		expect(service.listPlaybacks('owner')).toHaveLength(0);
		expect(writer).toHaveBeenCalledWith(
			'owner',
			expect.objectContaining({ kind: 'movie', fileId: 'file-1', completed: true })
		);
	});

	it('keeps a playback alive while a renderer device is online and ticks progress every 15 s', () => {
		const created = createSolo();
		hub.register({ userId: 'owner', deviceId: 'dev-1', send: () => {} });
		service.reportRenderer(
			created.id,
			{ status: 'ready', positionSec: 0, when: now },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		advance(16_000);
		writer.mockClear();
		service.sweep();
		expect(writer).toHaveBeenCalledWith('owner', expect.objectContaining({ positionSec: 16 }));
		advance(80_000);
		service.sweep();
		expect(service.listPlaybacks('owner')).toHaveLength(1);
	});

	it('keeps a solo playback alive past the orphan timeout while heartbeats keep coming', () => {
		hub.register({ userId: 'owner', deviceId: 'dev-1', send: () => {} });
		const created = createSolo();
		service.reportRenderer(
			created.id,
			{ status: 'ready', positionSec: 0, when: now },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		for (let i = 0; i < 5; i++) {
			advance(30_000);
			service.reportRenderer(
				created.id,
				{ status: 'heartbeat' },
				{ userId: 'owner', deviceId: 'dev-1' }
			);
			service.sweep();
		}
		expect(service.listPlaybacks('owner')).toHaveLength(1);
	});

	it('keeps a reconnected renderer alive once heartbeats resume inside the orphan window', () => {
		const first = hub.register({ userId: 'owner', deviceId: 'dev-1', send: () => {} });
		const created = createSolo();
		service.reportRenderer(
			created.id,
			{ status: 'ready', positionSec: 0, when: now },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		advance(10_000);
		first.close();
		hub.register({ userId: 'owner', deviceId: 'dev-1', send: () => {} });
		advance(30_000);
		service.reportRenderer(
			created.id,
			{ status: 'heartbeat' },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		advance(100_000);
		service.sweep();
		expect(service.listPlaybacks('owner')).toHaveLength(1);
	});

	it('ends a solo playback as empty when a reconnected renderer never sends heartbeats', () => {
		const events: Array<[string, unknown]> = [];
		const send = (event: string, data: unknown) => events.push([event, data]);
		const first = hub.register({ userId: 'owner', deviceId: 'dev-1', send });
		const created = createSolo();
		service.reportRenderer(
			created.id,
			{ status: 'ready', positionSec: 0, when: now },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		advance(10_000);
		first.close();
		hub.register({ userId: 'owner', deviceId: 'dev-1', send });
		advance(95_000);
		service.sweep();
		expect(service.listPlaybacks('owner')).toHaveLength(0);
		expect(
			events.some(
				([event, data]) =>
					event === 'playbackGone' && (data as { reason: string }).reason === 'empty'
			)
		).toBe(true);
	});

	it('treats a heartbeat as activity without bumping revision or changing state and ready', () => {
		const events: Array<[string, unknown]> = [];
		hub.register({
			userId: 'owner',
			deviceId: 'dev-1',
			send: (event, data) => events.push([event, data])
		});
		const created = createSolo();
		const playing = service.reportRenderer(
			created.id,
			{ status: 'ready', positionSec: 0, when: now },
			{ userId: 'owner', deviceId: 'dev-1' }
		)!;
		expect(playing.state).toBe('playing');
		advance(10_000);
		events.length = 0;
		const beat = service.reportRenderer(
			created.id,
			{ status: 'heartbeat' },
			{ userId: 'owner', deviceId: 'dev-1' }
		)!;
		expect(beat.revision).toBe(playing.revision);
		expect(beat.state).toBe('playing');
		expect(beat.anchorAt).toBe(playing.anchorAt);
		expect(beat.updatedAt).toBe(playing.updatedAt);
		expect(beat.renderers[0]!.ready).toBe(true);
		expect(events).toHaveLength(0);

		const meta = service.reportRenderer(
			created.id,
			{ status: 'heartbeat', pingMs: 750 },
			{ userId: 'owner', deviceId: 'dev-1' }
		)!;
		expect(meta.revision).toBe(playing.revision);
		expect(meta.renderers[0]!.pingMs).toBe(750);
		expect(events).toHaveLength(1);
		expect(events[0]![0]).toBe('playback');

		const paused = service.intent(
			created.id,
			{ intent: 'pause' },
			{ userId: 'owner', deviceId: 'dev-1' }
		)!;
		advance(1000);
		const pausedBeat = service.reportRenderer(
			created.id,
			{ status: 'heartbeat' },
			{ userId: 'owner', deviceId: 'dev-1' }
		)!;
		expect(pausedBeat.state).toBe('paused');
		expect(pausedBeat.revision).toBe(paused.revision);
	});

	it('accepts a heartbeat while waiting without completing the wait', () => {
		hub.register({ userId: 'owner', deviceId: 'dev-1', send: () => {} });
		const created = createSolo();
		advance(5000);
		const beat = service.reportRenderer(
			created.id,
			{ status: 'heartbeat' },
			{ userId: 'owner', deviceId: 'dev-1' }
		)!;
		expect(beat.state).toBe('waiting');
		expect(beat.waitingReason).toBe('load');
		expect(beat.renderers[0]!.ready).toBe(false);
		expect(beat.revision).toBe(created.revision);
		advance(25_001);
		service.sweep();
		expect(service.getPlayback('owner', created.id).state).toBe('playing');
	});

	it('rejects a heartbeat from a device that is not a renderer', () => {
		const created = createSolo();
		let caught: unknown;
		try {
			service.reportRenderer(
				created.id,
				{ status: 'heartbeat' },
				{ userId: 'owner', deviceId: 'other' }
			);
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(PlaybackContextError);
		expect((caught as PlaybackContextError).status).toBe(403);
		expect((caught as PlaybackContextError).code).toBe('NOT_RENDERER');
	});

	it('emits playbackGone with the error on failure', () => {
		const created = createSolo();
		const events: Array<[string, unknown]> = [];
		hub.register({
			userId: 'owner',
			deviceId: 'dev-1',
			send: (event, data) => events.push([event, data])
		});
		service.reportRenderer(
			created.id,
			{ status: 'failed', error: 'decoder died' },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		expect(
			events.some(
				([event, data]) =>
					event === 'playbackGone' &&
					(data as { reason: string }).reason === 'failed' &&
					(data as { error: string }).error === 'decoder died'
			)
		).toBe(true);
	});
});

describe('one device one playback', () => {
	it('detaches the target device from another playback on create and ends the empty one', () => {
		const events: Array<[string, unknown]> = [];
		hub.register({
			userId: 'owner',
			deviceId: 'dev-1',
			send: (event, data) => events.push([event, data])
		});
		const first = createSolo();
		service.reportRenderer(
			first.id,
			{ status: 'ready', positionSec: 0, when: now },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		events.length = 0;
		const second = createSolo({
			media: { kind: 'movie', fileId: 'file-2', title: 'Movie Two', durationSec: 200 }
		});
		expect(service.listPlaybacks('owner').map((playback) => playback.id)).toEqual([second.id]);
		expect(
			events.some(
				([event, data]) =>
					event === 'playbackGone' &&
					(data as { id: string }).id === first.id &&
					(data as { reason: string }).reason === 'empty'
			)
		).toBe(true);
		expect(second).toMatchObject({ state: 'waiting', waitingReason: 'load' });
		expect(second.renderers.map((renderer) => renderer.deviceId)).toEqual(['dev-1']);
		for (const playback of service.listPlaybacks('owner')) {
			expect(
				playback.renderers.filter((renderer) => renderer.deviceId === 'dev-1').length
			).toBeLessThanOrEqual(1);
		}
	});

	it('ends a solo playback when its renderer is attached to another playback', () => {
		const first = createSolo();
		service.reportRenderer(
			first.id,
			{ status: 'ready', positionSec: 0, when: now },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		const second = createSolo({
			deviceId: 'dev-2',
			deviceName: 'Bedroom TV',
			media: { kind: 'movie', fileId: 'file-2', title: 'Movie Two', durationSec: 200 }
		});
		const attached = service.intent(
			second.id,
			{ intent: 'attachRenderer', deviceId: 'dev-1' },
			{ userId: 'owner', deviceId: 'dev-2', targetDeviceName: 'Living TV' }
		)!;
		expect(service.listPlaybacks('owner').map((playback) => playback.id)).toEqual([second.id]);
		expect(attached.renderers.map((renderer) => renderer.deviceId)).toEqual(['dev-2', 'dev-1']);
	});

	it('keeps a crowd alive when one of its renderers moves to another playback', () => {
		const first = createSolo();
		makeCrowd(first.id);
		readyBoth(first.id);
		const second = createSolo({
			deviceId: 'dev-3',
			deviceName: 'Tablet',
			media: { kind: 'movie', fileId: 'file-2', title: 'Movie Two', durationSec: 200 }
		});
		const attached = service.intent(
			second.id,
			{ intent: 'attachRenderer', deviceId: 'dev-1' },
			{ userId: 'owner', deviceId: 'dev-3', targetDeviceName: 'Living TV' }
		)!;
		const remaining = service.listPlaybacks('owner');
		expect(remaining.map((playback) => playback.id).sort()).toEqual([first.id, second.id].sort());
		const kept = remaining.find((playback) => playback.id === first.id)!;
		expect(kept.renderers.map((renderer) => renderer.deviceId)).toEqual(['dev-2']);
		expect(kept.state).toBe('playing');
		expect(attached.renderers.map((renderer) => renderer.deviceId)).toEqual(['dev-3', 'dev-1']);

		const waiting = createSolo({
			deviceId: 'dev-4',
			deviceName: 'Kitchen TV',
			media: { kind: 'movie', fileId: 'file-3', title: 'Movie Three', durationSec: 300 }
		});
		service.intent(
			waiting.id,
			{ intent: 'attachRenderer', deviceId: 'dev-5' },
			{ userId: 'owner', deviceId: 'dev-4', targetDeviceName: 'Hall TV' }
		);
		const other = createSolo({
			deviceId: 'dev-6',
			deviceName: 'Office TV',
			media: { kind: 'movie', fileId: 'file-4', title: 'Movie Four', durationSec: 400 }
		});
		service.intent(
			other.id,
			{ intent: 'attachRenderer', deviceId: 'dev-4' },
			{ userId: 'owner', deviceId: 'dev-6', targetDeviceName: 'Kitchen TV' }
		);
		const keptWaiting = service.getPlayback('owner', waiting.id);
		expect(keptWaiting.renderers.map((renderer) => renderer.deviceId)).toEqual(['dev-5']);
		expect(keptWaiting.state).toBe('playing');
	});

	it('returns a no-op snapshot when the device is already a renderer of the playback', () => {
		const created = createSolo();
		const attached = service.intent(
			created.id,
			{ intent: 'attachRenderer', deviceId: 'dev-1' },
			{ userId: 'owner', deviceId: 'dev-1', targetDeviceName: 'Living TV' }
		)!;
		expect(attached.id).toBe(created.id);
		expect(attached.revision).toBe(created.revision);
		expect(attached.renderers.map((renderer) => renderer.deviceId)).toEqual(['dev-1']);
	});

	it('leaves another playback alone when a create uses a different device', () => {
		const first = createSolo();
		service.reportRenderer(
			first.id,
			{ status: 'ready', positionSec: 0, when: now },
			{ userId: 'owner', deviceId: 'dev-1' }
		);
		const before = service.getPlayback('owner', first.id);
		const second = createSolo({
			deviceId: 'dev-2',
			deviceName: 'Bedroom TV',
			media: { kind: 'movie', fileId: 'file-2', title: 'Movie Two', durationSec: 200 }
		});
		const playbacks = service.listPlaybacks('owner');
		expect(playbacks.map((playback) => playback.id).sort()).toEqual([first.id, second.id].sort());
		const kept = playbacks.find((playback) => playback.id === first.id)!;
		expect(kept.state).toBe('playing');
		expect(kept.revision).toBe(before.revision);
		expect(kept.renderers.map((renderer) => renderer.deviceId)).toEqual(['dev-1']);
		expect(second.renderers.map((renderer) => renderer.deviceId)).toEqual(['dev-2']);
	});
});
