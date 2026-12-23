/**
 * Filesystem Browse API regression tests.
 *
 * Bug #495: opening a folder with thousands of subdirectories freezes the server.
 * Root cause: isManagedRootPath() re-resolves ALL configured root folders (sync DB
 * query + per-root mkdtemp write-test + 2x statfs) for EVERY subdirectory entry.
 * Regression guard: the root-folder resolution must happen once per request, not
 * once per directory entry.
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { api } from '../../../../test/api-helper';

const SUBDIR_COUNT = 300;

const rootFolderStats = vi.hoisted(() => ({
	instances: 0,
	getFoldersCalls: 0
}));

class MockRootFolderService {
	constructor() {
		rootFolderStats.instances++;
	}

	async getFolders(): Promise<unknown[]> {
		rootFolderStats.getFoldersCalls++;
		return [];
	}
}

vi.mock('#lib/server/downloadClients/RootFolderService.js', () => ({
	RootFolderService: MockRootFolderService
}));

const mockLogger = vi.hoisted(() => ({
	info: vi.fn(),
	error: vi.fn(),
	warn: vi.fn(),
	debug: vi.fn(),
	child: vi.fn().mockReturnThis()
}));

vi.mock('#lib/logging/index.js', () => ({
	logger: mockLogger,
	createChildLogger: vi.fn(() => mockLogger)
}));

const { GET } = await import('./+server');

let testDir: string;

/**
 * Fixtures live under the checkout, not os.tmpdir(): `/tmp` is on the path
 * guard's denylist (a browse request may not open system directories), so a
 * tmpdir fixture is refused before the route ever reads it.
 * A folder of its own: other suites write in .test-tmp at the same time.
 */
const SCRATCH_ROOT = join(process.cwd(), '.test-tmp', 'browse');

describe('Filesystem Browse API', () => {
	beforeAll(async () => {
		await mkdir(SCRATCH_ROOT, { recursive: true });
	});

	afterAll(async () => {
		await rm(SCRATCH_ROOT, { recursive: true, force: true });
	});

	beforeEach(() => {
		rootFolderStats.instances = 0;
		rootFolderStats.getFoldersCalls = 0;
	});

	// Per test, not per file: every test replaces testDir, so a file-level
	// cleanup left all but the last one behind in /tmp.
	afterEach(async () => {
		if (testDir) {
			await rm(testDir, { recursive: true, force: true });
			testDir = '';
		}
	});

	it('resolves configured root folders exactly once per request, not once per directory entry (bug #495)', async () => {
		testDir = await mkdtemp(join(SCRATCH_ROOT, 'browse-'));
		await Promise.all(
			Array.from({ length: SUBDIR_COUNT }, (_, i) => mkdir(join(testDir, `subdir_${i}`)))
		);
		await writeFile(join(testDir, 'sample.mkv'), 'fake video');
		await writeFile(join(testDir, 'sample2.mkv'), 'fake video');

		const url = `http://localhost/api/filesystem/browse?path=${encodeURIComponent(testDir)}&includeFiles=true&fileFilter=video&excludeManagedRoots=true`;
		const { status, data } = await api.get<{
			entries: Array<{ name: string; isDirectory: boolean }>;
		}>(GET, { url });

		expect(status).toBe(200);
		expect(data.entries).toHaveLength(SUBDIR_COUNT + 2);

		// The bug: one full root-folder re-resolution PER subdirectory (plus the
		// two top-level boundary checks). Must be a small constant after the fix.
		expect(rootFolderStats.getFoldersCalls).toBeLessThanOrEqual(3);
	});

	it('serves a listing for a directory whose name is not a well-known base path', async () => {
		testDir = await mkdtemp(join(SCRATCH_ROOT, 'browse-'));
		await mkdir(join(testDir, 'media2'));
		await mkdir(join(testDir, 'media2', 'Movies'));

		const url = `http://localhost/api/filesystem/browse?path=${encodeURIComponent(join(testDir, 'media2'))}`;
		const { status, data } = await api.get<{
			entries: Array<{ name: string }>;
			error?: string;
		}>(GET, { url });

		expect(status).toBe(200);
		expect(data.error).toBeUndefined();
		expect(data.entries.map((entry) => entry.name)).toEqual(['Movies']);
	});

	it('does not list, and refuses to open, a blocked directory', async () => {
		testDir = await mkdtemp(join(SCRATCH_ROOT, 'browse-'));
		const blockedDir = join(testDir, 'blocked');
		await mkdir(blockedDir);
		await mkdir(join(testDir, 'media2'));

		const previousDataDir = process.env.DATA_DIR;
		process.env.DATA_DIR = blockedDir;
		try {
			const listing = await api.get<{ entries: Array<{ name: string }> }>(GET, {
				url: `http://localhost/api/filesystem/browse?path=${encodeURIComponent(testDir)}`
			});
			expect(listing.status).toBe(200);
			expect(listing.data.entries.map((entry) => entry.name)).toEqual(['media2']);

			const direct = await api.get<{ error?: string }>(GET, {
				url: `http://localhost/api/filesystem/browse?path=${encodeURIComponent(blockedDir)}`
			});
			expect(direct.status).toBe(403);
			expect(direct.data.error).toContain('Access denied');
		} finally {
			if (previousDataDir === undefined) {
				delete process.env.DATA_DIR;
			} else {
				process.env.DATA_DIR = previousDataDir;
			}
		}
	});
});
