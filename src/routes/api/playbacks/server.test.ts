import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRequestEvent } from '../../../test/api-helper.js';
import {
	createTestDb,
	destroyTestDb,
	clearTestDb,
	type TestDatabase
} from '../../../test/db-helper.js';
import { devices, session, user } from '#lib/server/db/schema.js';
import { hub } from '#lib/server/realtime/hub.js';
import {
	createPlaybackContextService,
	setPlaybackContextService
} from '#lib/server/playback/context/index.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	}
}));

const progressMock = vi.hoisted(() => ({
	playbackFileExists: vi.fn(),
	savePlaybackProgress: vi.fn()
}));
vi.mock('#lib/server/playback/progress.js', () => progressMock);

const { GET: LIST, POST: CREATE } = await import('./+server.js');
const { GET: GET_ONE } = await import('./[id]/+server.js');
const { POST: INTENT } = await import('./[id]/intents/+server.js');
const { POST: RENDERER } = await import('./[id]/renderer/+server.js');
const { GET: USERS } = await import('./users/+server.js');

const NOW = '2026-12-30T12:00:00.000Z';
const USER_ID = 'test-user-user';
const ADMIN_ID = 'test-admin-user';
const FRIEND_ID = 'friend-user';
const OWNER_KEY = 'device-key-owner1';
const ADMIN_KEY = 'device-key-admin1';

let now = 1_760_000_000_000;
const writer = vi.fn();

function event(
	method: string,
	url: string,
	options: {
		deviceKey?: string;
		body?: unknown;
		auth?: 'admin' | 'user' | false;
		params?: Record<string, string>;
	} = {}
) {
	const headers: Record<string, string> = {};
	if (options.deviceKey) headers['x-cinephage-device'] = options.deviceKey;
	const request = new Request(url, {
		method,
		headers: { 'content-type': 'application/json', ...headers },
		body: options.body === undefined ? undefined : JSON.stringify(options.body)
	});
	return createRequestEvent(request, options.params ?? {}, {
		auth: options.auth ?? 'user',
		url
	}) as never;
}

function insertDevice(id: string, userId = USER_ID, name = 'Target') {
	testDb.db
		.insert(devices)
		.values({
			id,
			userId,
			deviceKey: `key-${id}-1234`,
			name,
			type: 'tv',
			platform: 'webos',
			appVersion: null,
			createdAt: NOW,
			lastSeenAt: NOW
		})
		.run();
}

beforeEach(() => {
	hub.reset();
	clearTestDb(testDb);
	testDb.db.delete(session).run();
	testDb.db.delete(user).run();
	testDb.db
		.insert(user)
		.values([
			{
				id: USER_ID,
				email: 'user@test.local',
				username: 'viewer',
				role: 'user',
				createdAt: NOW,
				updatedAt: NOW
			},
			{
				id: ADMIN_ID,
				email: 'admin@test.local',
				username: 'admin',
				role: 'admin',
				createdAt: NOW,
				updatedAt: NOW
			},
			{
				id: FRIEND_ID,
				email: 'friend@test.local',
				username: 'friend',
				role: 'user',
				createdAt: NOW,
				updatedAt: NOW
			}
		])
		.run();
	progressMock.playbackFileExists.mockReset();
	progressMock.savePlaybackProgress.mockReset();
	progressMock.playbackFileExists.mockResolvedValue(true);
	writer.mockReset();
	now = 1_760_000_000_000;
	setPlaybackContextService(
		createPlaybackContextService({
			now: () => now,
			sweepIntervalMs: 0,
			progressWriter: writer as never,
			hub
		})
	);
});

afterEach(() => {
	setPlaybackContextService(null);
	hub.reset();
});

afterAll(() => {
	destroyTestDb(testDb);
});

async function createPlayback(overrides: Record<string, unknown> = {}) {
	const res = await CREATE(
		event('POST', 'http://localhost/api/playbacks', {
			deviceKey: OWNER_KEY,
			body: {
				media: { kind: 'movie', fileId: 'file-1', title: 'Movie One', durationSec: 100 },
				startAtSec: 5,
				autoplay: true,
				...overrides
			}
		})
	);
	return { res, body: (await res.json()) as { playback: Record<string, any> } };
}

describe('playbacks API', () => {
	it('requires auth, a device, a valid body and a real file', async () => {
		expect(
			(await LIST(event('GET', 'http://localhost/api/playbacks', { auth: false }))).status
		).toBe(401);
		const noDevice = await CREATE(
			event('POST', 'http://localhost/api/playbacks', {
				body: { media: { kind: 'movie', fileId: 'file-1' } }
			})
		);
		expect(noDevice.status).toBe(400);
		expect(((await noDevice.json()) as { code: string }).code).toBe('DEVICE_REQUIRED');

		const bad = await CREATE(
			event('POST', 'http://localhost/api/playbacks', {
				deviceKey: OWNER_KEY,
				body: { media: { kind: 'track', fileId: 'file-1' } }
			})
		);
		expect(bad.status).toBe(400);
		expect(((await bad.json()) as { code: string }).code).toBe('VALIDATION_ERROR');

		progressMock.playbackFileExists.mockResolvedValueOnce(false);
		const ghost = await CREATE(
			event('POST', 'http://localhost/api/playbacks', {
				deviceKey: OWNER_KEY,
				body: { media: { kind: 'movie', fileId: 'ghost' } }
			})
		);
		expect(ghost.status).toBe(404);
		expect(((await ghost.json()) as { code: string }).code).toBe('FILE_NOT_FOUND');
	});

	it('creates a solo playback and lists/gets it with membership checks', async () => {
		const { res, body } = await createPlayback();
		expect(res.status).toBe(201);
		const playback = body.playback;
		expect(playback).toMatchObject({
			state: 'waiting',
			waitingReason: 'load',
			positionSec: 5,
			crowd: false,
			repeat: 'off',
			joinable: false,
			invites: [],
			ownerUserId: USER_ID
		});
		expect(playback.members).toEqual([{ userId: USER_ID, name: 'user_tester', role: 'owner' }]);
		expect(playback.renderers).toHaveLength(1);
		expect(playback.renderers[0].deviceId).not.toBe(OWNER_KEY);
		expect(playback.media).toMatchObject({
			fileId: 'file-1',
			title: 'Movie One',
			durationSec: 100
		});

		const list = await LIST(event('GET', 'http://localhost/api/playbacks'));
		expect(list.status).toBe(200);
		expect(((await list.json()) as { playbacks: unknown[] }).playbacks).toHaveLength(1);

		const one = await GET_ONE(
			event('GET', `http://localhost/api/playbacks/${playback.id}`, { params: { id: playback.id } })
		);
		expect(one.status).toBe(200);
		expect(((await one.json()) as { id: string }).id).toBe(playback.id);

		const stranger = await GET_ONE(
			event('GET', `http://localhost/api/playbacks/${playback.id}`, {
				auth: 'admin',
				params: { id: playback.id }
			})
		);
		expect(stranger.status).toBe(403);
		expect(((await stranger.json()) as { code: string }).code).toBe('FORBIDDEN');

		const missing = await GET_ONE(
			event('GET', 'http://localhost/api/playbacks/nope', { params: { id: 'nope' } })
		);
		expect(missing.status).toBe(404);
	});

	it('drives the solo fast path through renderer reports and intents', async () => {
		const { body } = await createPlayback();
		const id = body.playback.id;
		const deviceId = body.playback.renderers[0].deviceId as string;

		const ready = await RENDERER(
			event('POST', `http://localhost/api/playbacks/${id}/renderer`, {
				deviceKey: OWNER_KEY,
				params: { id },
				body: { status: 'ready', positionSec: 5, when: now, isPlaying: false }
			})
		);
		expect(ready.status).toBe(200);
		expect(((await ready.json()) as { playback: { state: string } }).playback.state).toBe(
			'playing'
		);

		const sought = await INTENT(
			event('POST', `http://localhost/api/playbacks/${id}/intents`, {
				deviceKey: OWNER_KEY,
				params: { id },
				body: { intent: 'seek', positionSec: 42 }
			})
		);
		expect(sought.status).toBe(200);
		expect(
			((await sought.json()) as { playback: { positionSec: number } }).playback.positionSec
		).toBe(42);

		const paused = await INTENT(
			event('POST', `http://localhost/api/playbacks/${id}/intents`, {
				deviceKey: OWNER_KEY,
				params: { id },
				body: { intent: 'pause' }
			})
		);
		expect(((await paused.json()) as { playback: { state: string } }).playback.state).toBe(
			'paused'
		);

		insertDevice('d-phone');
		hub.register({ userId: USER_ID, deviceId: 'd-phone', send: () => {} });
		const attached = await INTENT(
			event('POST', `http://localhost/api/playbacks/${id}/intents`, {
				deviceKey: OWNER_KEY,
				params: { id },
				body: { intent: 'attachRenderer', deviceId: 'd-phone' }
			})
		);
		expect(attached.status).toBe(200);
		const attachedBody = (await attached.json()) as {
			playback: { crowd: boolean; renderers: unknown[] };
		};
		expect(attachedBody.playback.crowd).toBe(true);
		expect(attachedBody.playback.renderers).toHaveLength(2);

		insertDevice('d-offline');
		const offline = await INTENT(
			event('POST', `http://localhost/api/playbacks/${id}/intents`, {
				deviceKey: OWNER_KEY,
				params: { id },
				body: { intent: 'attachRenderer', deviceId: 'd-offline' }
			})
		);
		expect(offline.status).toBe(409);
		expect(((await offline.json()) as { code: string }).code).toBe('DEVICE_OFFLINE');

		insertDevice('d-foreign', ADMIN_ID);
		const foreign = await INTENT(
			event('POST', `http://localhost/api/playbacks/${id}/intents`, {
				deviceKey: OWNER_KEY,
				params: { id },
				body: { intent: 'attachRenderer', deviceId: 'd-foreign' }
			})
		);
		expect(foreign.status).toBe(404);
		expect(((await foreign.json()) as { code: string }).code).toBe('DEVICE_NOT_FOUND');

		const notRenderer = await RENDERER(
			event('POST', `http://localhost/api/playbacks/${id}/renderer`, {
				auth: 'admin',
				deviceKey: ADMIN_KEY,
				params: { id },
				body: { status: 'ready', positionSec: 42 }
			})
		);
		expect(notRenderer.status).toBe(403);
		expect(((await notRenderer.json()) as { code: string }).code).toBe('NOT_RENDERER');

		const detached = await INTENT(
			event('POST', `http://localhost/api/playbacks/${id}/intents`, {
				deviceKey: OWNER_KEY,
				params: { id },
				body: { intent: 'detachRenderer', deviceId: 'd-phone' }
			})
		);
		expect(
			((await detached.json()) as { playback: { renderers: unknown[] } }).playback.renderers
		).toHaveLength(1);
		expect(deviceId).toMatch(/[0-9a-f-]{36}/);
	});

	it('accepts a renderer heartbeat without changing state or revision and rejects unknown statuses', async () => {
		const { body } = await createPlayback();
		const id = body.playback.id;
		const deviceId = body.playback.renderers[0].deviceId as string;

		const ready = await RENDERER(
			event('POST', `http://localhost/api/playbacks/${id}/renderer`, {
				deviceKey: OWNER_KEY,
				params: { id },
				body: { status: 'ready', positionSec: 5, when: now, isPlaying: false }
			})
		);
		expect(ready.status).toBe(200);
		const readyBody = (await ready.json()) as {
			playback: {
				revision: number;
				state: string;
				renderers: Array<{ deviceId: string; ready: boolean }>;
			};
		};
		expect(readyBody.playback.state).toBe('playing');

		now += 5000;
		const beat = await RENDERER(
			event('POST', `http://localhost/api/playbacks/${id}/renderer`, {
				deviceKey: OWNER_KEY,
				params: { id },
				body: { status: 'heartbeat' }
			})
		);
		expect(beat.status).toBe(200);
		const beatBody = (await beat.json()) as {
			playback: {
				revision: number;
				state: string;
				renderers: Array<{ deviceId: string; ready: boolean }>;
			};
		};
		expect(beatBody.playback.revision).toBe(readyBody.playback.revision);
		expect(beatBody.playback.state).toBe('playing');
		expect(beatBody.playback.renderers.find((r) => r.deviceId === deviceId)?.ready).toBe(true);

		const unknown = await RENDERER(
			event('POST', `http://localhost/api/playbacks/${id}/renderer`, {
				deviceKey: OWNER_KEY,
				params: { id },
				body: { status: 'stalled' }
			})
		);
		expect(unknown.status).toBe(400);

		const notRenderer = await RENDERER(
			event('POST', `http://localhost/api/playbacks/${id}/renderer`, {
				auth: 'admin',
				deviceKey: ADMIN_KEY,
				params: { id },
				body: { status: 'heartbeat' }
			})
		);
		expect(notRenderer.status).toBe(403);
		expect(((await notRenderer.json()) as { code: string }).code).toBe('NOT_RENDERER');
	});

	it('handles joinable parties, owner-only member controls and stop ending the playback', async () => {
		const { body } = await createPlayback();
		const id = body.playback.id;

		const joinable = await INTENT(
			event('POST', `http://localhost/api/playbacks/${id}/intents`, {
				deviceKey: OWNER_KEY,
				params: { id },
				body: { intent: 'setJoinable', joinable: true, name: '  Party  ' }
			})
		);
		expect(joinable.status).toBe(200);
		const joinableBody = (await joinable.json()) as {
			playback: { joinable: boolean; name: string };
		};
		expect(joinableBody.playback).toMatchObject({ joinable: true, name: 'Party' });

		const adminView = await GET_ONE(
			event('GET', `http://localhost/api/playbacks/${id}`, { auth: 'admin', params: { id } })
		);
		expect(adminView.status).toBe(403);

		const notInvitedJoin = await INTENT(
			event('POST', `http://localhost/api/playbacks/${id}/intents`, {
				auth: 'admin',
				deviceKey: ADMIN_KEY,
				params: { id },
				body: { intent: 'join' }
			})
		);
		expect(notInvitedJoin.status).toBe(403);
		expect(((await notInvitedJoin.json()) as { code: string }).code).toBe('FORBIDDEN');

		const missingInvite = await INTENT(
			event('POST', `http://localhost/api/playbacks/${id}/intents`, {
				deviceKey: OWNER_KEY,
				params: { id },
				body: { intent: 'addInvite', userId: 'nobody' }
			})
		);
		expect(missingInvite.status).toBe(404);
		expect(((await missingInvite.json()) as { code: string }).code).toBe('USER_NOT_FOUND');

		const invalidInvite = await INTENT(
			event('POST', `http://localhost/api/playbacks/${id}/intents`, {
				deviceKey: OWNER_KEY,
				params: { id },
				body: { intent: 'addInvite' }
			})
		);
		expect(invalidInvite.status).toBe(400);
		expect(((await invalidInvite.json()) as { code: string }).code).toBe('VALIDATION_ERROR');

		const invited = await INTENT(
			event('POST', `http://localhost/api/playbacks/${id}/intents`, {
				deviceKey: OWNER_KEY,
				params: { id },
				body: { intent: 'addInvite', userId: ADMIN_ID }
			})
		);
		expect(invited.status).toBe(200);
		expect(
			(
				(await invited.json()) as {
					playback: { invites: Array<{ userId: string; name: string }> };
				}
			).playback.invites
		).toEqual([{ userId: ADMIN_ID, name: 'admin' }]);

		const invitedSelf = await INTENT(
			event('POST', `http://localhost/api/playbacks/${id}/intents`, {
				deviceKey: OWNER_KEY,
				params: { id },
				body: { intent: 'addInvite', userId: USER_ID }
			})
		);
		expect(invitedSelf.status).toBe(200);
		expect(
			(
				(await invitedSelf.json()) as {
					playback: { invites: Array<{ userId: string; name: string }> };
				}
			).playback.invites
		).toEqual([{ userId: ADMIN_ID, name: 'admin' }]);

		const invitedView = await GET_ONE(
			event('GET', `http://localhost/api/playbacks/${id}`, { auth: 'admin', params: { id } })
		);
		expect(invitedView.status).toBe(200);

		const joined = await INTENT(
			event('POST', `http://localhost/api/playbacks/${id}/intents`, {
				auth: 'admin',
				deviceKey: ADMIN_KEY,
				params: { id },
				body: { intent: 'join' }
			})
		);
		expect(joined.status).toBe(200);
		expect(
			((await joined.json()) as { playback: { members: unknown[] } }).playback.members
		).toHaveLength(2);

		const nonOwnerInvite = await INTENT(
			event('POST', `http://localhost/api/playbacks/${id}/intents`, {
				auth: 'admin',
				deviceKey: ADMIN_KEY,
				params: { id },
				body: { intent: 'addInvite', userId: FRIEND_ID }
			})
		);
		expect(nonOwnerInvite.status).toBe(403);

		const nonOwnerUninvite = await INTENT(
			event('POST', `http://localhost/api/playbacks/${id}/intents`, {
				auth: 'admin',
				deviceKey: ADMIN_KEY,
				params: { id },
				body: { intent: 'removeInvite', userId: ADMIN_ID }
			})
		);
		expect(nonOwnerUninvite.status).toBe(403);

		const uninvited = await INTENT(
			event('POST', `http://localhost/api/playbacks/${id}/intents`, {
				deviceKey: OWNER_KEY,
				params: { id },
				body: { intent: 'removeInvite', userId: ADMIN_ID }
			})
		);
		expect(uninvited.status).toBe(200);
		const uninvitedBody = (await uninvited.json()) as {
			playback: { invites: unknown[]; members: Array<{ userId: string }> };
		};
		expect(uninvitedBody.playback.invites).toEqual([]);
		expect(uninvitedBody.playback.members.map((member) => member.userId)).toEqual([
			USER_ID,
			ADMIN_ID
		]);

		const notOwner = await INTENT(
			event('POST', `http://localhost/api/playbacks/${id}/intents`, {
				auth: 'admin',
				deviceKey: ADMIN_KEY,
				params: { id },
				body: { intent: 'setJoinable', joinable: false }
			})
		);
		expect(notOwner.status).toBe(403);

		const notRenderer = await RENDERER(
			event('POST', `http://localhost/api/playbacks/${id}/renderer`, {
				auth: 'admin',
				deviceKey: ADMIN_KEY,
				params: { id },
				body: { status: 'ready', positionSec: 0 }
			})
		);
		expect(notRenderer.status).toBe(403);
		expect(((await notRenderer.json()) as { code: string }).code).toBe('NOT_RENDERER');

		const missingUser = await INTENT(
			event('POST', `http://localhost/api/playbacks/${id}/intents`, {
				deviceKey: OWNER_KEY,
				params: { id },
				body: { intent: 'addMember', userId: 'nobody' }
			})
		);
		expect(missingUser.status).toBe(404);
		expect(((await missingUser.json()) as { code: string }).code).toBe('USER_NOT_FOUND');

		const added = await INTENT(
			event('POST', `http://localhost/api/playbacks/${id}/intents`, {
				deviceKey: OWNER_KEY,
				params: { id },
				body: { intent: 'addMember', userId: FRIEND_ID }
			})
		);
		expect(added.status).toBe(200);
		expect(
			((await added.json()) as { playback: { members: unknown[] } }).playback.members
		).toHaveLength(3);

		const removed = await INTENT(
			event('POST', `http://localhost/api/playbacks/${id}/intents`, {
				deviceKey: OWNER_KEY,
				params: { id },
				body: { intent: 'removeMember', userId: ADMIN_ID }
			})
		);
		expect(
			(
				(await removed.json()) as { playback: { members: Array<{ userId: string }> } }
			).playback.members.map((m) => m.userId)
		).toEqual([USER_ID, FRIEND_ID]);

		const stopped = await INTENT(
			event('POST', `http://localhost/api/playbacks/${id}/intents`, {
				deviceKey: OWNER_KEY,
				params: { id },
				body: { intent: 'stop' }
			})
		);
		expect(stopped.status).toBe(200);
		expect(await stopped.json()).toEqual({ playback: null });
		expect(
			(await GET_ONE(event('GET', `http://localhost/api/playbacks/${id}`, { params: { id } })))
				.status
		).toBe(404);
	});

	it('keeps joinable playbacks invite-only for list, get and join', async () => {
		const { body } = await createPlayback();
		const id = body.playback.id;

		const listAsAdmin = async () => {
			const res = await LIST(event('GET', 'http://localhost/api/playbacks', { auth: 'admin' }));
			expect(res.status).toBe(200);
			return (
				(await res.json()) as {
					playbacks: Array<{
						id: string;
						joinable: boolean;
						name?: string;
						invites: Array<{ userId: string; name: string }>;
					}>;
				}
			).playbacks;
		};

		expect((await listAsAdmin()).map((playback) => playback.id)).not.toContain(id);

		const joinClosed = await INTENT(
			event('POST', `http://localhost/api/playbacks/${id}/intents`, {
				auth: 'admin',
				deviceKey: ADMIN_KEY,
				params: { id },
				body: { intent: 'join' }
			})
		);
		expect(joinClosed.status).toBe(403);
		expect(((await joinClosed.json()) as { code: string }).code).toBe('FORBIDDEN');

		const opened = await INTENT(
			event('POST', `http://localhost/api/playbacks/${id}/intents`, {
				deviceKey: OWNER_KEY,
				params: { id },
				body: { intent: 'setJoinable', joinable: true, name: 'Movie Night' }
			})
		);
		expect(opened.status).toBe(200);

		expect((await listAsAdmin()).map((playback) => playback.id)).not.toContain(id);
		const hiddenGet = await GET_ONE(
			event('GET', `http://localhost/api/playbacks/${id}`, { auth: 'admin', params: { id } })
		);
		expect(hiddenGet.status).toBe(403);
		const hiddenJoin = await INTENT(
			event('POST', `http://localhost/api/playbacks/${id}/intents`, {
				auth: 'admin',
				deviceKey: ADMIN_KEY,
				params: { id },
				body: { intent: 'join' }
			})
		);
		expect(hiddenJoin.status).toBe(403);
		expect(((await hiddenJoin.json()) as { error: string }).error).toBe(
			'Not invited to this playback'
		);

		const invite = await INTENT(
			event('POST', `http://localhost/api/playbacks/${id}/intents`, {
				deviceKey: OWNER_KEY,
				params: { id },
				body: { intent: 'addInvite', userId: ADMIN_ID }
			})
		);
		expect(invite.status).toBe(200);

		const visible = await listAsAdmin();
		expect(visible.find((playback) => playback.id === id)).toMatchObject({
			joinable: true,
			name: 'Movie Night',
			invites: [{ userId: ADMIN_ID, name: 'admin' }]
		});
		const invitedGet = await GET_ONE(
			event('GET', `http://localhost/api/playbacks/${id}`, { auth: 'admin', params: { id } })
		);
		expect(invitedGet.status).toBe(200);

		const closed = await INTENT(
			event('POST', `http://localhost/api/playbacks/${id}/intents`, {
				deviceKey: OWNER_KEY,
				params: { id },
				body: { intent: 'setJoinable', joinable: false }
			})
		);
		expect(closed.status).toBe(200);
		expect((await listAsAdmin()).map((playback) => playback.id)).not.toContain(id);
		const closedGet = await GET_ONE(
			event('GET', `http://localhost/api/playbacks/${id}`, { auth: 'admin', params: { id } })
		);
		expect(closedGet.status).toBe(403);

		const reopened = await INTENT(
			event('POST', `http://localhost/api/playbacks/${id}/intents`, {
				deviceKey: OWNER_KEY,
				params: { id },
				body: { intent: 'setJoinable', joinable: true }
			})
		);
		expect(reopened.status).toBe(200);
		const joined = await INTENT(
			event('POST', `http://localhost/api/playbacks/${id}/intents`, {
				auth: 'admin',
				deviceKey: ADMIN_KEY,
				params: { id },
				body: { intent: 'join' }
			})
		);
		expect(joined.status).toBe(200);

		const closedAgain = await INTENT(
			event('POST', `http://localhost/api/playbacks/${id}/intents`, {
				deviceKey: OWNER_KEY,
				params: { id },
				body: { intent: 'setJoinable', joinable: false }
			})
		);
		expect(closedAgain.status).toBe(200);
		expect((await listAsAdmin()).map((playback) => playback.id)).toContain(id);
	});

	it('validates rendererDeviceId on create for ownership and online presence', async () => {
		insertDevice('d-tv');
		const offline = await CREATE(
			event('POST', 'http://localhost/api/playbacks', {
				deviceKey: OWNER_KEY,
				body: {
					media: { kind: 'movie', fileId: 'file-1', title: 'Movie One' },
					rendererDeviceId: 'd-tv'
				}
			})
		);
		expect(offline.status).toBe(409);
		expect(((await offline.json()) as { code: string }).code).toBe('DEVICE_OFFLINE');

		insertDevice('d-other-owner', ADMIN_ID);
		const foreign = await CREATE(
			event('POST', 'http://localhost/api/playbacks', {
				deviceKey: OWNER_KEY,
				body: {
					media: { kind: 'movie', fileId: 'file-1', title: 'Movie One' },
					rendererDeviceId: 'd-other-owner'
				}
			})
		);
		expect(foreign.status).toBe(404);
		expect(((await foreign.json()) as { code: string }).code).toBe('DEVICE_NOT_FOUND');

		hub.register({ userId: USER_ID, deviceId: 'd-tv', send: () => {} });
		const online = await CREATE(
			event('POST', 'http://localhost/api/playbacks', {
				deviceKey: OWNER_KEY,
				body: {
					media: { kind: 'movie', fileId: 'file-1', title: 'Movie One' },
					rendererDeviceId: 'd-tv'
				}
			})
		);
		expect(online.status).toBe(201);
		const body = (await online.json()) as { playback: { renderers: Array<{ deviceId: string }> } };
		expect(body.playback.renderers[0].deviceId).toBe('d-tv');
	});

	it('lists non-banned users for the invite picker with id and name only', async () => {
		testDb.db
			.insert(user)
			.values([
				{
					id: 'display-user',
					name: 'Real Name',
					displayUsername: 'Zed Display',
					email: 'display@test.local',
					username: 'display_user',
					createdAt: NOW,
					updatedAt: NOW
				},
				{
					id: 'name-user',
					name: 'Alpha Name',
					email: 'alpha@test.local',
					username: 'alpha',
					createdAt: NOW,
					updatedAt: NOW
				},
				{
					id: 'anon-user',
					email: 'anon@test.local',
					username: 'anon',
					createdAt: NOW,
					updatedAt: NOW
				},
				{
					id: 'bare-user',
					email: 'bare@test.local',
					createdAt: NOW,
					updatedAt: NOW
				},
				{
					id: 'twin-b',
					name: 'Twin',
					email: 'twinb@test.local',
					username: 'twin_b',
					createdAt: NOW,
					updatedAt: NOW
				},
				{
					id: 'twin-a',
					name: 'Twin',
					email: 'twina@test.local',
					username: 'twin_a',
					createdAt: NOW,
					updatedAt: NOW
				},
				{
					id: 'null-banned',
					email: 'null@test.local',
					username: 'nullbanned',
					banned: null,
					createdAt: NOW,
					updatedAt: NOW
				},
				{
					id: 'banned-user',
					email: 'banned@test.local',
					username: 'banned',
					banned: 1,
					createdAt: NOW,
					updatedAt: NOW
				}
			])
			.run();

		const unauthorized = await USERS(
			event('GET', 'http://localhost/api/playbacks/users', { auth: false })
		);
		expect(unauthorized.status).toBe(401);

		const res = await USERS(event('GET', 'http://localhost/api/playbacks/users'));
		expect(res.status).toBe(200);
		const body = (await res.json()) as { users: Array<Record<string, unknown>> };
		expect(body.users).toEqual([
			{ id: ADMIN_ID, name: 'admin' },
			{ id: 'name-user', name: 'Alpha Name' },
			{ id: 'anon-user', name: 'anon' },
			{ id: FRIEND_ID, name: 'friend' },
			{ id: 'null-banned', name: 'nullbanned' },
			{ id: 'twin-a', name: 'Twin' },
			{ id: 'twin-b', name: 'Twin' },
			{ id: 'bare-user', name: 'User' },
			{ id: USER_ID, name: 'viewer' },
			{ id: 'display-user', name: 'Zed Display' }
		]);
		for (const entry of body.users) {
			expect(Object.keys(entry).sort()).toEqual(['id', 'name']);
		}
		const raw = JSON.stringify(body);
		expect(raw).not.toContain('@test.local');
		expect(raw).not.toContain('banned-user');
	});
});
