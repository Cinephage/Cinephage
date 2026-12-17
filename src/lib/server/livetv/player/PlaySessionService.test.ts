import { describe, expect, it } from 'vitest';
import { PlaySessionService } from './PlaySessionService.js';

function fakeClock(start = 1_000_000) {
	let now = start;
	return {
		now: () => now,
		advance: (ms: number) => {
			now += ms;
		}
	};
}

describe('PlaySessionService', () => {
	it('creates a session readable until it expires', () => {
		const clock = fakeClock();
		const service = new PlaySessionService(clock.now);

		const session = service.create({
			userId: 'user-1',
			lineupItemId: 'item-1',
			ttlMs: 1000
		});

		expect(session.id).toMatch(/^ps_/);
		expect(service.get(session.id)).toEqual(session);
		clock.advance(1000);
		expect(service.get(session.id)).toBeNull();
	});

	it('stops only the owner’s session', () => {
		const service = new PlaySessionService();
		const session = service.create({ userId: 'user-1', lineupItemId: 'item-1', ttlMs: 60_000 });

		expect(service.stop(session.id, 'user-2')).toBe('forbidden');
		expect(service.get(session.id)).not.toBeNull();

		expect(service.stop(session.id, 'user-1')).toBe('stopped');
		expect(service.get(session.id)).toBeNull();
		expect(service.stop(session.id, 'user-1')).toBe('missing');
	});

	it('counts only live sessions', () => {
		const clock = fakeClock();
		const service = new PlaySessionService(clock.now);
		service.create({ userId: 'user-1', lineupItemId: 'item-1', ttlMs: 1000 });
		service.create({ userId: 'user-2', lineupItemId: 'item-2', ttlMs: 5000 });

		expect(service.count()).toBe(2);
		clock.advance(1000);
		expect(service.count()).toBe(1);
	});
});
