/**
 * Camoufox browser provisioning.
 *
 * The launcher pins one browser build per release and installs it on demand,
 * but that first download (browser + GeoIP, ~1.4GB on Linux) would block the
 * first challenge solve and usually time it out. Do the check at startup
 * instead: when the paired build is not the active install, fetch it in the
 * background so self-hosted deployments track the build the installed launcher
 * expects.
 *
 * The launcher was renamed Camoucat; its npm package is `camoucat` and the
 * old `camoufox` name is deprecated. Every path below comes from that
 * package's declared entry points (its `bin` field and its `camoucat_pin`
 * export), not from its internal file layout.
 *
 * Memory: `camoucat fetch` downloads the release zip into
 * `mkdtemp(os.tmpdir() + '/camoucat-')` and then extracts it with AdmZip,
 * which reads the whole ~1.3GB zip into the child's memory. When /tmp is a
 * tmpfs (usual in LXC and Docker) the zip is held in RAM twice, and a fetch
 * that gets OOM-killed leaves its zip behind in /tmp, so every restart starts
 * with less memory than the last. To keep small containers alive:
 *  - the CLI's temp dir is pointed at an on-disk dir under DATA_DIR (os.tmpdir()
 *    honours TMPDIR/TMP/TEMP, which the child gets explicitly);
 *  - leftover `camoucat-*` temp dirs are removed before fetching;
 *  - the fetch is skipped when the memory or disk it needs is not available;
 *  - a fetch that killed the process is remembered, and after repeated crashes
 *    auto-fetch backs off instead of re-downloading on every restart.
 *
 * Disable with CAMOUFOX_AUTO_FETCH=false (air-gapped installs).
 */

import { spawn } from 'node:child_process';
import {
	mkdirSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
	statfsSync,
	writeFileSync
} from 'node:fs';
import { createRequire } from 'node:module';
import { freemem, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { CamoucatFetcher, findInstalledVersion, INSTALL_DIR, installedVerStr } from 'camoucat';
import { createChildLogger } from '#lib/logging/index.js';

const logger = createChildLogger({ logDomain: 'indexers' as const });

/** The launcher package (Camoufox's new name; same code, same exports). */
const LAUNCHER_PACKAGE = 'camoucat';

/** Browser downloads are ~1.4GB on Linux; allow a slow link to finish. */
const FETCH_TIMEOUT_MS = 30 * 60_000;

/**
 * What camoucat names its download temp dirs: `mkdtemp('<os.tmpdir()>/camoucat-')`
 * appends six random characters.
 */
export const FETCH_TEMP_DIR_PATTERN = /^camoucat-[A-Za-z0-9]{6}$/;

/**
 * A leftover in the shared system temp dir is only removed once nothing has
 * written to it for this long, so a `camoucat fetch` someone runs by hand is
 * not pulled out from under them. Our own temp dir is only used by this
 * process, so its leftovers are removed at once.
 */
const SYSTEM_TEMP_MIN_AGE_MS = 15 * 60_000;

/**
 * The fetch child holds the whole release zip (1.6 GiB) in memory while it
 * extracts, plus the inflated entry being written: 2.1 GiB at its peak. Below
 * this, starting the fetch risks the OOM killer taking the whole service down.
 */
export const MIN_FETCH_MEMORY_BYTES = 2.5 * 1024 ** 3;

/** Room in the temp dir for the release zip (1.6 GiB). */
export const MIN_FETCH_DISK_BYTES = 2 * 1024 ** 3;

/**
 * Room in the install dir for the extracted browser and its GeoIP
 * data (3.1 GiB). The zip is only deleted afterwards, so one disk has to hold both.
 */
export const MIN_INSTALL_DISK_BYTES = 3.5 * 1024 ** 3;

/** After this many fetches that died with the process, stop auto-fetching... */
export const MAX_CRASHED_ATTEMPTS = 2;

/** ...for this long, then allow one more try. */
export const CRASH_BACKOFF_MS = 24 * 60 * 60_000;

/** Persisted across restarts so a crash loop does not re-download forever. */
export interface ProvisionState {
	/** The pin these counters belong to; a new pin starts over. */
	pinTag: string;
	/** Set while a fetch runs; still set at startup means the process died mid-fetch. */
	inProgressSince: number | null;
	/** Consecutive fetches that ended with the process (or the child) being killed. */
	crashedAttempts: number;
	lastCrashAt: number | null;
}

/**
 * Decide whether the paired browser build needs to be fetched.
 *
 * `pairedInstalled` says whether the build the launcher pins is present, and
 * `pinTag` is that pin ("v156.0.1-beta.34") or null in a dev checkout that
 * pins nothing - there the launcher's own on-demand install is good enough, so
 * do not churn. Checking the pinned build rather than the active build means a
 * deliberate `camoucat set` choice is left alone.
 */
export function shouldProvisionBrowser(pairedInstalled: boolean, pinTag: string | null): boolean {
	if (!pinTag) return false;
	return !pairedInstalled;
}

/**
 * The launcher CLI, taken from the package manifest's `bin` field so a
 * renamed entry file in a future release cannot silently break provisioning.
 */
export function resolveCliPath(): string | null {
	try {
		const require = createRequire(import.meta.url);
		const manifestPath = require.resolve(`${LAUNCHER_PACKAGE}/package.json`);
		const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
			bin?: string | Record<string, string>;
		};
		const bin = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin?.[LAUNCHER_PACKAGE];
		return bin ? join(dirname(manifestPath), bin) : null;
	} catch (error) {
		logger.debug({ err: error }, '[CamoufoxProvision] Launcher CLI not resolvable');
		return null;
	}
}

/** The browser build the launcher pins, from its exported pin file. */
export function readPinTag(): string | null {
	try {
		const pinPath = createRequire(import.meta.url).resolve(
			`${LAUNCHER_PACKAGE}/camoucat_pin/browser-pin.json`
		);
		const parsed = JSON.parse(readFileSync(pinPath, 'utf8')) as { tag?: unknown };
		return typeof parsed.tag === 'string' && parsed.tag.length > 0 ? parsed.tag : null;
	} catch {
		return null;
	}
}

/**
 * The on-disk dir the fetch downloads into, under DATA_DIR rather than /tmp
 * so the 1.3GB zip never lands in a memory-backed tmpfs.
 */
export function resolveFetchTempDir(dataDir: string = process.env.DATA_DIR || 'data'): string {
	return resolve(dataDir, 'tmp', 'camoucat');
}

/**
 * The CLI's environment: os.tmpdir() reads TMPDIR on POSIX and TMP/TEMP on
 * Windows, so setting all three moves camoucat's download dir.
 */
export function buildFetchEnv(tempDir: string, baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	return { ...baseEnv, TMPDIR: tempDir, TMP: tempDir, TEMP: tempDir };
}

function newestMtimeMs(dir: string): number {
	let newest = statSync(dir).mtimeMs;
	for (const entry of readdirSync(dir)) {
		try {
			newest = Math.max(newest, statSync(join(dir, entry)).mtimeMs);
		} catch {
			// Vanished while we looked; ignore.
		}
	}
	return newest;
}

/**
 * Remove camoucat download dirs a killed fetch left in `dir`. Only names that
 * match camoucat's own mkdtemp pattern are touched, and only once nothing in
 * them changed for `minAgeMs`. Returns the removed paths; never throws.
 */
export function cleanupStaleFetchTempDirs(
	dir: string,
	minAgeMs: number,
	now = Date.now()
): string[] {
	const removed: string[] = [];
	let entries: string[];
	try {
		entries = readdirSync(dir);
	} catch {
		return removed;
	}
	for (const name of entries) {
		if (!FETCH_TEMP_DIR_PATTERN.test(name)) continue;
		const fullPath = join(dir, name);
		try {
			if (!statSync(fullPath).isDirectory()) continue;
			if (minAgeMs > 0 && now - newestMtimeMs(fullPath) < minAgeMs) continue;
			rmSync(fullPath, { recursive: true, force: true });
			removed.push(fullPath);
		} catch (error) {
			logger.debug(
				{ err: error, path: fullPath },
				'[CamoufoxProvision] Could not remove leftover fetch temp dir'
			);
		}
	}
	return removed;
}

/** Free space for a directory, and which disk that is. */
export interface DiskSpace {
	dir: string;
	free: number;
	device: number;
}

/**
 * Whether there is room to run the fetch. `availableMemory` should be the
 * memory left to this process's cgroup (process.availableMemory()), which is
 * what the OOM killer goes by in a container.
 */
export function checkFetchResources(
	availableMemory: number,
	temp: DiskSpace | null,
	install: DiskSpace | null
): { ok: true } | { ok: false; reason: string } {
	if (availableMemory < MIN_FETCH_MEMORY_BYTES) {
		return {
			ok: false,
			reason: `only ${toMiB(availableMemory)} MiB of memory available, the fetch needs about ${toMiB(MIN_FETCH_MEMORY_BYTES)} MiB`
		};
	}
	const oneDisk = temp !== null && install !== null && temp.device === install.device;
	const needs: [DiskSpace | null, number][] = oneDisk
		? [[install, MIN_FETCH_DISK_BYTES + MIN_INSTALL_DISK_BYTES]]
		: [
				[temp, MIN_FETCH_DISK_BYTES],
				[install, MIN_INSTALL_DISK_BYTES]
			];
	for (const [disk, needed] of needs) {
		if (disk !== null && disk.free < needed) {
			return {
				ok: false,
				reason: `only ${toMiB(disk.free)} MiB of disk free in ${disk.dir}, the fetch needs about ${toMiB(needed)} MiB there`
			};
		}
	}
	return { ok: true };
}

function toMiB(bytes: number): number {
	return Math.round(bytes / 1024 ** 2);
}

/**
 * Fold the previous run's state into this start: a fetch still marked in
 * progress means the process died during it (the usual OOM-kill signature),
 * so it counts as a crashed attempt. A different pin starts over.
 */
export function reconcileProvisionState(
	previous: ProvisionState | null,
	pinTag: string
): ProvisionState {
	if (!previous || previous.pinTag !== pinTag) {
		return { pinTag, inProgressSince: null, crashedAttempts: 0, lastCrashAt: null };
	}
	if (previous.inProgressSince !== null) {
		return {
			pinTag,
			inProgressSince: null,
			crashedAttempts: previous.crashedAttempts + 1,
			lastCrashAt: previous.inProgressSince
		};
	}
	return { ...previous };
}

/** Whether repeated crashes mean this start should not fetch. */
export function isInCrashBackoff(state: ProvisionState, now = Date.now()): boolean {
	if (state.crashedAttempts < MAX_CRASHED_ATTEMPTS || state.lastCrashAt === null) return false;
	return now - state.lastCrashAt < CRASH_BACKOFF_MS;
}

/** The state after a fetch the process lived to see the end of. */
export function recordFetchOutcome(
	state: ProvisionState,
	outcome: 'success' | 'failed' | 'killed',
	now = Date.now()
): ProvisionState {
	if (outcome === 'success') {
		return { ...state, inProgressSince: null, crashedAttempts: 0, lastCrashAt: null };
	}
	if (outcome === 'killed') {
		return {
			...state,
			inProgressSince: null,
			crashedAttempts: state.crashedAttempts + 1,
			lastCrashAt: now
		};
	}
	return { ...state, inProgressSince: null };
}

const STATE_FILE = 'provision-state.json';

export function readProvisionState(tempDir: string): ProvisionState | null {
	try {
		const parsed = JSON.parse(readFileSync(join(tempDir, STATE_FILE), 'utf8')) as ProvisionState;
		if (typeof parsed?.pinTag !== 'string' || typeof parsed.crashedAttempts !== 'number') {
			return null;
		}
		return {
			pinTag: parsed.pinTag,
			inProgressSince: typeof parsed.inProgressSince === 'number' ? parsed.inProgressSince : null,
			crashedAttempts: parsed.crashedAttempts,
			lastCrashAt: typeof parsed.lastCrashAt === 'number' ? parsed.lastCrashAt : null
		};
	} catch {
		return null;
	}
}

export function writeProvisionState(tempDir: string, state: ProvisionState): void {
	try {
		writeFileSync(join(tempDir, STATE_FILE), JSON.stringify(state));
	} catch (error) {
		logger.debug({ err: error }, '[CamoufoxProvision] Could not persist provisioning state');
	}
}

function availableMemoryBytes(): number {
	// Accounts for the cgroup limit in a container; os.freemem() may report the host.
	const available = typeof process.availableMemory === 'function' ? process.availableMemory() : 0;
	return available > 0 ? available : freemem();
}

/** `dir` may not exist yet: its nearest existing parent is on the same disk. */
export function diskSpace(dir: string): DiskSpace | null {
	for (let existing = dir; ; existing = dirname(existing)) {
		try {
			const stats = statfsSync(existing);
			return { dir, free: stats.bavail * stats.bsize, device: statSync(existing).dev };
		} catch {
			if (dirname(existing) === existing) return null;
		}
	}
}

interface CliResult {
	code: number | null;
	signal: NodeJS.Signals | null;
	timedOut: boolean;
	output: string;
}

function runCli(
	cliPath: string,
	args: string[],
	timeoutMs: number,
	env: NodeJS.ProcessEnv
): Promise<CliResult> {
	return new Promise((resolvePromise) => {
		const child = spawn(process.execPath, [cliPath, ...args], {
			stdio: ['ignore', 'pipe', 'pipe'],
			env
		});
		let output = '';
		let timedOut = false;
		const capture = (chunk: Buffer) => {
			output += chunk.toString();
			if (output.length > 4000) {
				output = output.slice(-4000);
			}
		};
		child.stdout?.on('data', capture);
		child.stderr?.on('data', capture);

		const timer = setTimeout(() => {
			logger.warn('[CamoufoxProvision] Browser fetch timed out; aborting it');
			timedOut = true;
			child.kill('SIGKILL');
		}, timeoutMs);

		child.once('error', () => {
			clearTimeout(timer);
			resolvePromise({ code: null, signal: null, timedOut, output });
		});
		child.once('close', (code, signal) => {
			clearTimeout(timer);
			resolvePromise({ code, signal, timedOut, output });
		});
	});
}

/**
 * The launcher downloads a missing browser by itself when it is started: into
 * /tmp, inside this process, past every check in this file and past
 * CAMOUFOX_AUTO_FETCH=false. The fetch below is the only one allowed; it runs
 * in its own process and is not affected.
 */
CamoucatFetcher.prototype.install = async () => {
	throw new Error('The installed captcha browser does not fit this version of Cinephage');
};

let fetchRunning = false;

/**
 * Why the browser cannot be started now, or null when it is installed.
 *
 * Ask before every launch: during a first install the launcher takes the
 * half-extracted browser for old data and deletes it.
 */
export function missingBrowserReason(): string | null {
	if (process.env.CAMOUCAT_EXECUTABLE_PATH || process.env.CAMOUFOX_EXECUTABLE_PATH) return null;
	try {
		installedVerStr();
		return null;
	} catch {
		return fetchRunning
			? 'The captcha browser is being installed'
			: 'The captcha browser is not installed. The log says why: search it for CamoufoxProvision';
	}
}

/**
 * Check the paired browser and fetch it when needed. Intended to run once at
 * startup: never throws, and the download runs in a child process so the
 * caller is not blocked.
 */
export async function ensureCamoufoxBrowserInBackground(): Promise<void> {
	try {
		if (process.env.CAMOUFOX_AUTO_FETCH === 'false') {
			logger.info('[CamoufoxProvision] Auto-fetch disabled (CAMOUFOX_AUTO_FETCH=false)');
			return;
		}

		// Leftovers from a fetch killed under the old /tmp location hold memory
		// on a tmpfs whether or not this start fetches anything.
		const systemLeftovers = cleanupStaleFetchTempDirs(tmpdir(), SYSTEM_TEMP_MIN_AGE_MS);
		if (systemLeftovers.length > 0) {
			logger.info(
				{ removed: systemLeftovers },
				'[CamoufoxProvision] Removed leftover browser download dirs from the system temp dir'
			);
		}

		const cliPath = resolveCliPath();
		if (!cliPath) return;
		const pinTag = readPinTag();

		let pairedInstalled = false;
		if (pinTag) {
			try {
				pairedInstalled = findInstalledVersion(pinTag.replace(/^v/, '')) !== null;
			} catch {
				pairedInstalled = false;
			}
		}

		const tempDir = resolveFetchTempDir();
		mkdirSync(tempDir, { recursive: true });
		const ownLeftovers = cleanupStaleFetchTempDirs(tempDir, 0);
		if (ownLeftovers.length > 0) {
			logger.info(
				{ removed: ownLeftovers },
				'[CamoufoxProvision] Removed leftover browser download dirs from an interrupted fetch'
			);
		}

		if (!shouldProvisionBrowser(pairedInstalled, pinTag) || !pinTag) {
			if (pinTag) {
				logger.info(
					{ paired: pinTag },
					'[CamoufoxProvision] Camoufox browser paired with this launcher is installed'
				);
			} else {
				logger.debug('[CamoufoxProvision] This launcher pins no browser build; skipping');
			}
			return;
		}

		let state = reconcileProvisionState(readProvisionState(tempDir), pinTag);
		writeProvisionState(tempDir, state);
		if (isInCrashBackoff(state)) {
			logger.warn(
				{ paired: pinTag, crashedAttempts: state.crashedAttempts },
				`[CamoufoxProvision] Earlier browser fetches were killed (likely out of memory); not retrying for 24h. Give the container more memory; to try again sooner, delete ${join(tempDir, STATE_FILE)} and restart`
			);
			return;
		}

		const resources = checkFetchResources(
			availableMemoryBytes(),
			diskSpace(tempDir),
			diskSpace(INSTALL_DIR)
		);
		if (!resources.ok) {
			logger.warn(
				{ paired: pinTag, tempDir, installDir: INSTALL_DIR },
				`[CamoufoxProvision] Skipping the browser fetch: ${resources.reason}. Captcha solving stays unavailable until the browser is installed (set CAMOUFOX_AUTO_FETCH=false to silence this)`
			);
			return;
		}

		logger.info(
			{ paired: pinTag, tempDir },
			'[CamoufoxProvision] Fetching the Camoufox build paired with this launcher (background; captcha solving becomes available when it finishes)'
		);

		state = { ...state, inProgressSince: Date.now() };
		writeProvisionState(tempDir, state);

		fetchRunning = true;
		const result = await runCli(
			cliPath,
			['fetch'],
			FETCH_TIMEOUT_MS,
			buildFetchEnv(tempDir, process.env)
		).finally(() => (fetchRunning = false));

		// A killed child skips camoucat's own temp cleanup.
		cleanupStaleFetchTempDirs(tempDir, 0);

		if (result.code === 0) {
			writeProvisionState(tempDir, recordFetchOutcome(state, 'success'));
			logger.info('[CamoufoxProvision] Browser provisioning complete');
			return;
		}

		const killed = result.signal !== null && !result.timedOut;
		writeProvisionState(tempDir, recordFetchOutcome(state, killed ? 'killed' : 'failed'));
		logger.warn(
			{
				code: result.code,
				signal: result.signal,
				output: result.output.trim().slice(-500)
			},
			killed
				? '[CamoufoxProvision] Browser fetch was killed (likely out of memory); the next start tries again'
				: '[CamoufoxProvision] Browser provisioning failed; the next start tries again'
		);
	} catch (error) {
		logger.warn({ err: error }, '[CamoufoxProvision] Unexpected provisioning error');
	}
}
