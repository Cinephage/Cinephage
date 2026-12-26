import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../../../test/api-helper.js';

const { addSeriesToLibrary } = vi.hoisted(() => ({ addSeriesToLibrary: vi.fn() }));

vi.mock('#lib/server/db/index.js', () => ({ db: {}, sqlite: {} }));
vi.mock('#lib/server/library/add/add-series.js', () => ({ addSeriesToLibrary }));

const { POST } = await import('./+server.js');

describe('POST /api/library/series', () => {
	beforeEach(() => {
		addSeriesToLibrary.mockReset().mockResolvedValue({ outcome: 'added', seriesId: 'show' });
	});

	it('takes the seasons as TMDB numbers them, as the add dialog lists them', async () => {
		const { status } = await api.post(
			POST,
			{ tmdbId: 77, rootFolderId: 'tv', monitoredSeasons: [1, 2] },
			{ auth: 'user' }
		);

		expect(status).toBe(200);
		expect(addSeriesToLibrary).toHaveBeenCalledWith(
			expect.objectContaining({ tmdbId: 77, monitoredSeasons: [1, 2] }),
			{ selectionNumbering: 'tmdb' }
		);
	});
});
