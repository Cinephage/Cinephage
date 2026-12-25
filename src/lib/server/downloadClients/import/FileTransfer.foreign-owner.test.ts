/**
 * A hard link keeps the owner of the downloaded file, often the download
 * client, and only the owner may change the mode of a file.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { warn, chmod, stat } = vi.hoisted(() => ({ warn: vi.fn(), chmod: vi.fn(), stat: vi.fn() }));

vi.mock('#lib/logging/index.js', () => ({
	createChildLogger: () => ({ info: vi.fn(), warn, error: vi.fn(), debug: vi.fn() })
}));
vi.mock('fs/promises', async (importOriginal) => ({
	...(await importOriginal<typeof import('fs/promises')>()),
	chmod,
	stat
}));

const { applyFileMode } = await import('./FileTransfer');

describe('applyFileMode on a file of another user', () => {
	beforeEach(() => {
		warn.mockReset();
		chmod.mockReset().mockRejectedValue(new Error('EPERM: operation not permitted, chmod'));
	});

	it.each([0o664, 0o775])('says nothing when mode %o gives the access asked for', async (mode) => {
		stat.mockResolvedValue({ mode: 0o100000 | mode });

		await applyFileMode('/library/film.mkv', 0o664);

		expect(warn).not.toHaveBeenCalled();
	});

	it('warns when some of it is missing', async () => {
		stat.mockResolvedValue({ mode: 0o100600 });

		await applyFileMode('/library/film.mkv', 0o664);

		expect(warn).toHaveBeenCalledTimes(1);
	});

	it('warns when the file cannot be looked at either', async () => {
		stat.mockRejectedValue(new Error('ENOENT'));

		await applyFileMode('/library/film.mkv', 0o664);

		expect(warn).toHaveBeenCalledTimes(1);
	});
});
