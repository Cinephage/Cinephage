import { beforeEach, describe, expect, it, vi } from 'vitest';

const listPendingMock = vi.fn();

vi.mock('#lib/server/music/MusicScanIssueService.js', () => ({
	musicScanIssueService: { listPending: listPendingMock }
}));

vi.mock('#lib/server/db/index.js', async () => {
	const { createTestDb } = await import('../../../../test/db-helper.js');
	return createTestDb();
});

const { GET } = await import('./+server');

function event(role: 'admin' | 'user') {
	return {
		locals: { user: { id: 'u1', role } }
	} as unknown as Parameters<typeof GET>[0];
}

describe('GET /api/music/scan-issues', () => {
	beforeEach(() => {
		listPendingMock.mockReturnValue([
			{
				id: 'i1',
				folder: '/media/Music/Unknown Artist/Unknown Album',
				albumTitle: null,
				artistName: null,
				reason: 'no-match',
				status: 'pending'
			}
		]);
	});

	it('returns absolute folders to an admin', async () => {
		const body = await (await GET(event('admin'))).json();
		expect(body.issues[0].folder).toBe('/media/Music/Unknown Artist/Unknown Album');
	});

	it('redacts the path prefix for a viewer', async () => {
		const body = await (await GET(event('user'))).json();
		expect(body.issues[0].folder).toBe('Unknown Album');
		expect(JSON.stringify(body)).not.toContain('/media/Music');
	});
});
