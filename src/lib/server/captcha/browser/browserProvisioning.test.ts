import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { CamoucatFetcher } from 'camoucat';
import { join, resolve } from 'node:path';

import {
	shouldProvisionBrowser,
	ensureCamoufoxBrowserInBackground,
	resolveCliPath,
	readPinTag,
	resolveFetchTempDir,
	buildFetchEnv,
	cleanupStaleFetchTempDirs,
	checkFetchResources,
	reconcileProvisionState,
	isInCrashBackoff,
	recordFetchOutcome,
	readProvisionState,
	writeProvisionState,
	MIN_FETCH_MEMORY_BYTES,
	MIN_FETCH_DISK_BYTES,
	MIN_INSTALL_DISK_BYTES,
	diskSpace,
	MAX_CRASHED_ATTEMPTS,
	CRASH_BACKOFF_MS,
	type ProvisionState
} from './browserProvisioning';

describe('shouldProvisionBrowser', () => {
	it('skips when the launcher pins nothing (dev checkout)', () => {
		expect(shouldProvisionBrowser(false, null)).toBe(false);
	});

	it('provisions when the paired build is not installed', () => {
		expect(shouldProvisionBrowser(false, 'v156.0.1-beta.34')).toBe(true);
	});

	it('skips when the paired build is installed (even if another build is active)', () => {
		expect(shouldProvisionBrowser(true, 'v156.0.1-beta.34')).toBe(false);
	});
});

describe('launcher package resolution', () => {
	it('resolves the installed launcher CLI through its package manifest', () => {
		const cliPath = resolveCliPath();
		expect(cliPath).toBeTruthy();
		expect(existsSync(cliPath as string)).toBe(true);
	});

	it('reads the pinned browser build from the launcher package', () => {
		// The pin selects the browser build the launcher installs; losing it
		// silently disables startup provisioning.
		expect(readPinTag()).toMatch(/^v\d+\.\d+/);
	});
});

describe('ensureCamoufoxBrowserInBackground', () => {
	it('returns cleanly when auto-fetch is disabled', async () => {
		process.env.CAMOUFOX_AUTO_FETCH = 'false';
		try {
			await expect(ensureCamoufoxBrowserInBackground()).resolves.toBeUndefined();
		} finally {
			delete process.env.CAMOUFOX_AUTO_FETCH;
		}
	});
});

describe('fetch temp dir', () => {
	it('lives on disk under DATA_DIR, not in the system temp dir', () => {
		expect(resolveFetchTempDir('/srv/cinephage/data')).toBe(
			resolve('/srv/cinephage/data', 'tmp', 'camoucat')
		);
	});

	it('points every temp variable os.tmpdir() reads at that dir', () => {
		const env = buildFetchEnv('/data/tmp/camoucat', { PATH: '/usr/bin', TMPDIR: '/tmp' });
		expect(env).toMatchObject({
			PATH: '/usr/bin',
			TMPDIR: '/data/tmp/camoucat',
			TMP: '/data/tmp/camoucat',
			TEMP: '/data/tmp/camoucat'
		});
	});
});

describe('cleanupStaleFetchTempDirs', () => {
	let root: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), 'provision-test-'));
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	function makeFetchDir(name: string, ageMs: number): string {
		const dir = join(root, name);
		mkdirSync(dir);
		const zip = join(dir, 'camoucat.zip');
		writeFileSync(zip, 'partial');
		const when = new Date(Date.now() - ageMs);
		utimesSync(zip, when, when);
		utimesSync(dir, when, when);
		return dir;
	}

	it('removes leftover camoucat download dirs', () => {
		const leftover = makeFetchDir('camoucat-AbC123', 0);
		expect(cleanupStaleFetchTempDirs(root, 0)).toEqual([leftover]);
		expect(existsSync(leftover)).toBe(false);
	});

	it('leaves dirs that are not camoucat mkdtemp dirs alone', () => {
		const other = makeFetchDir('camoucat-cache', 0);
		const unrelated = makeFetchDir('something-AbC123', 0);
		writeFileSync(join(root, 'camoucat-Zz9999'), 'a file, not a dir');
		expect(cleanupStaleFetchTempDirs(root, 0)).toEqual([]);
		expect(existsSync(other)).toBe(true);
		expect(existsSync(unrelated)).toBe(true);
		expect(existsSync(join(root, 'camoucat-Zz9999'))).toBe(true);
	});

	it('keeps a dir that is still being written when a minimum age is asked for', () => {
		const active = makeFetchDir('camoucat-Active', 60_000);
		const stale = makeFetchDir('camoucat-Stale1', 60 * 60_000);
		expect(cleanupStaleFetchTempDirs(root, 15 * 60_000)).toEqual([stale]);
		expect(existsSync(active)).toBe(true);
	});

	it('returns nothing for a missing dir', () => {
		expect(cleanupStaleFetchTempDirs(join(root, 'missing'), 0)).toEqual([]);
	});
});

describe('checkFetchResources', () => {
	it('refuses when memory is short', () => {
		const result = checkFetchResources(MIN_FETCH_MEMORY_BYTES - 1, null, null);
		expect(result.ok).toBe(false);
	});

	const check = (temp: [free: number, device: number], install: [free: number, device: number]) =>
		checkFetchResources(
			MIN_FETCH_MEMORY_BYTES,
			{ dir: '/data/tmp', free: temp[0], device: temp[1] },
			{ dir: '/cache', free: install[0], device: install[1] }
		);

	it('wants room for the zip and the extracted browser when one disk holds both', () => {
		const both = MIN_FETCH_DISK_BYTES + MIN_INSTALL_DISK_BYTES;
		expect(check([both, 1], [both, 1]).ok).toBe(true);
		expect(check([both - 1, 1], [both - 1, 1]).ok).toBe(false);
	});

	it('looks at each disk by itself when there are two, and names the full one', () => {
		expect(check([MIN_FETCH_DISK_BYTES, 1], [MIN_INSTALL_DISK_BYTES, 2]).ok).toBe(true);
		expect(check([MIN_FETCH_DISK_BYTES - 1, 1], [MIN_INSTALL_DISK_BYTES, 2])).toMatchObject({
			ok: false,
			reason: expect.stringContaining('/data/tmp')
		});
		expect(check([MIN_FETCH_DISK_BYTES, 1], [MIN_INSTALL_DISK_BYTES - 1, 2])).toMatchObject({
			ok: false,
			reason: expect.stringContaining('/cache')
		});
	});

	it('allows the fetch when the disk is unknown', () => {
		expect(checkFetchResources(MIN_FETCH_MEMORY_BYTES, null, null).ok).toBe(true);
	});

	it('measures a directory that does not exist yet on the disk it will be on', () => {
		const missing = join(tmpdir(), 'not-there-yet', 'browsers');
		expect(diskSpace(missing)).toMatchObject({ dir: missing, device: diskSpace(tmpdir())!.device });
	});
});

describe('the launcher', () => {
	it('can no longer download a browser by itself', async () => {
		await expect(CamoucatFetcher.prototype.install()).rejects.toThrow('does not fit');
	});
});

describe('crash-loop guard', () => {
	const pin = 'v156.0.1-beta.34';
	const fresh: ProvisionState = {
		pinTag: pin,
		inProgressSince: null,
		crashedAttempts: 0,
		lastCrashAt: null
	};

	it('starts clean with no state or a different pin', () => {
		expect(reconcileProvisionState(null, pin)).toEqual(fresh);
		expect(
			reconcileProvisionState({ ...fresh, pinTag: 'v1.0', crashedAttempts: 5, lastCrashAt: 1 }, pin)
		).toEqual(fresh);
	});

	it('counts a fetch still marked in progress as a crash', () => {
		const state = reconcileProvisionState({ ...fresh, inProgressSince: 1000 }, pin);
		expect(state).toEqual({ ...fresh, crashedAttempts: 1, lastCrashAt: 1000 });
	});

	it('backs off after repeated crashes, then allows another try', () => {
		const now = 10 * CRASH_BACKOFF_MS;
		let state = fresh;
		for (let i = 0; i < MAX_CRASHED_ATTEMPTS; i++) {
			expect(isInCrashBackoff(state, now)).toBe(false);
			state = reconcileProvisionState({ ...state, inProgressSince: now - 1000 }, pin);
		}
		expect(isInCrashBackoff(state, now)).toBe(true);
		expect(isInCrashBackoff(state, now - 1000 + CRASH_BACKOFF_MS)).toBe(false);
	});

	it('counts a killed child as a crash and resets on success', () => {
		const killed = recordFetchOutcome({ ...fresh, inProgressSince: 1 }, 'killed', 500);
		expect(killed).toEqual({ ...fresh, crashedAttempts: 1, lastCrashAt: 500 });
		expect(recordFetchOutcome(killed, 'failed')).toEqual(killed);
		expect(recordFetchOutcome(killed, 'success')).toEqual(fresh);
	});

	describe('persistence', () => {
		let dir: string;
		beforeEach(() => {
			dir = mkdtempSync(join(tmpdir(), 'provision-state-'));
		});
		afterEach(() => {
			rmSync(dir, { recursive: true, force: true });
		});

		it('round-trips through the state file', () => {
			const state = { ...fresh, inProgressSince: 42, crashedAttempts: 1, lastCrashAt: 7 };
			writeProvisionState(dir, state);
			expect(readProvisionState(dir)).toEqual(state);
		});

		it('treats a missing or corrupt file as no state', () => {
			expect(readProvisionState(dir)).toBeNull();
			writeFileSync(join(dir, 'provision-state.json'), '{not json');
			expect(readProvisionState(dir)).toBeNull();
		});
	});
});
