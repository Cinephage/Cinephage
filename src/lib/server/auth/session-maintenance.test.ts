import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	createTestDb,
	destroyTestDb,
	clearTestDb,
	type TestDatabase
} from '../../../test/db-helper.js';
import { session, user } from '#lib/server/db/schema.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	}
}));

const mockLogger = vi.hoisted(() => ({
	info: vi.fn(),
	warn: vi.fn(),
	error: vi.fn(),
	debug: vi.fn(),
	child: vi.fn().mockReturnThis(),
	fatal: vi.fn(),
	trace: vi.fn()
}));

vi.mock('#lib/logging/index.js', () => ({
	logger: mockLogger,
	createChildLogger: vi.fn(() => mockLogger),
	createRequestLogger: vi.fn(() => mockLogger),
	runWithLogContext: vi.fn((_ctx: unknown, fn: () => unknown) => fn())
}));

const { pruneExpiredAuthSessions, pruneExpiredAuthSessionsForUser } =
	await import('./session-maintenance.js');

const NOW = new Date('2026-12-30T12:00:00.000Z');

beforeEach(() => {
	clearTestDb(testDb);
	testDb.db.delete(session).run();
	testDb.db.delete(user).run();
	testDb.db
		.insert(user)
		.values([
			{
				id: 'u1',
				email: 'u1@test.local',
				username: 'u1',
				role: 'user',
				createdAt: '2026-01-01T00:00:00.000Z',
				updatedAt: '2026-01-01T00:00:00.000Z'
			},
			{
				id: 'u2',
				email: 'u2@test.local',
				username: 'u2',
				role: 'user',
				createdAt: '2026-01-01T00:00:00.000Z',
				updatedAt: '2026-01-01T00:00:00.000Z'
			}
		])
		.run();
	testDb.db
		.insert(session)
		.values([
			{
				id: 'expired',
				userId: 'u1',
				token: 't-expired',
				expiresAt: '2026-12-29T00:00:00.000Z',
				createdAt: '2026-01-01T00:00:00.000Z',
				updatedAt: '2026-01-01T00:00:00.000Z'
			},
			{
				id: 'live',
				userId: 'u1',
				token: 't-live',
				expiresAt: '2026-12-31T00:00:00.000Z',
				createdAt: '2026-01-01T00:00:00.000Z',
				updatedAt: '2026-01-01T00:00:00.000Z'
			},
			{
				id: 'other-expired',
				userId: 'u2',
				token: 't-other',
				expiresAt: '2026-12-29T12:00:00.000Z',
				createdAt: '2026-01-01T00:00:00.000Z',
				updatedAt: '2026-01-01T00:00:00.000Z'
			}
		])
		.run();
});

afterAll(() => {
	destroyTestDb(testDb);
});

describe('session maintenance', () => {
	it('prunes expired sessions and keeps live rows', () => {
		expect(pruneExpiredAuthSessions(NOW)).toBe(2);
		const rows = testDb.db.select({ id: session.id }).from(session).all();
		expect(rows.map((row) => row.id)).toEqual(['live']);
	});

	it('prunes only the caller expired rows for GET /api/devices', () => {
		expect(pruneExpiredAuthSessionsForUser('u1', NOW)).toBe(1);
		const rows = testDb.db.select({ id: session.id }).from(session).all();
		expect(rows.map((row) => row.id).sort()).toEqual(['live', 'other-expired']);
	});
});
