import { beforeEach, describe, expect, it, vi } from 'vitest';
import { callHandlerRaw } from '../../../test/api-helper.js';
import { ValidationError } from '#lib/errors/index.js';

const service = vi.hoisted(() => ({ preview: vi.fn(), apply: vi.fn() }));
vi.mock('#lib/server/seerr-import/SeerrImportService.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/server/seerr-import/SeerrImportService.js')>()),
	getSeerrImportService: () => service
}));

const { POST: APPLY } = await import('./+server.js');
const { POST: PREVIEW } = await import('./preview/+server.js');

async function call(handler: unknown, body: unknown, auth: 'admin' | 'user' | false = 'admin') {
	const { status, response } = await callHandlerRaw(handler as never, 'POST', body, { auth });
	return { status, data: await response.json() };
}

beforeEach(() => {
	service.preview.mockReset().mockResolvedValue({ applied: false });
	service.apply.mockReset().mockResolvedValue({ applied: true });
});

describe('/api/seerr-import', () => {
	it('is for admins only', async () => {
		for (const handler of [PREVIEW, APPLY]) {
			expect((await call(handler, { file: 'db.sqlite3' }, 'user')).status).toBe(403);
			expect((await call(handler, { file: 'db.sqlite3' }, false)).status).toBe(401);
		}
		const withTokens = {
			file: 'db.sqlite3',
			includePlexTokens: true,
			keepWatchlistSetting: true
		};
		expect((await call(APPLY, withTokens, 'user')).status).toBe(403);
		expect((await call(APPLY, withTokens, false)).status).toBe(401);
		expect(service.preview).not.toHaveBeenCalled();
		expect(service.apply).not.toHaveBeenCalled();
	});

	it('previews and applies the named file', async () => {
		expect((await call(PREVIEW, { file: 'db.sqlite3' })).data).toEqual({
			success: true,
			report: { applied: false }
		});
		expect(service.apply).not.toHaveBeenCalled();
		expect((await call(APPLY, { file: 'db.sqlite3' })).data.report).toEqual({ applied: true });
		expect(service.apply).toHaveBeenLastCalledWith('db.sqlite3', {
			includePlexTokens: false,
			keepWatchlistSetting: false
		});

		await call(APPLY, { file: 'db.sqlite3', includePlexTokens: true });
		expect(service.apply).toHaveBeenLastCalledWith('db.sqlite3', {
			includePlexTokens: true,
			keepWatchlistSetting: false
		});

		const keep = { includePlexTokens: true, keepWatchlistSetting: true };
		await call(APPLY, { file: 'db.sqlite3', ...keep });
		expect(service.apply).toHaveBeenLastCalledWith('db.sqlite3', keep);
	});

	it('rejects a body it does not understand', async () => {
		for (const body of [{}, { file: 1 }, { file: 'a', other: true }]) {
			expect((await call(APPLY, body)).status).toBe(400);
			expect((await call(PREVIEW, body)).status).toBe(400);
		}
		expect((await call(APPLY, { file: 'a', includePlexTokens: 'yes' })).status).toBe(400);
		expect((await call(PREVIEW, { file: 'a', includePlexTokens: true })).status).toBe(400);
		expect((await call(APPLY, { file: 'a', keepWatchlistSetting: true })).status).toBe(400);
		expect(service.apply).not.toHaveBeenCalled();
	});

	it('passes a refusal of the file on', async () => {
		service.preview.mockRejectedValue(new ValidationError('db.sqlite3 is not a regular file'));
		const { status, data } = await call(PREVIEW, { file: 'db.sqlite3' });
		expect(status).toBe(400);
		expect(data.error).toContain('not a regular file');
	});
});
