/**
 * A pool of long-lived yt-dlp resolvers.
 *
 * A cold resolve costs ~2.2 s, and ~650 ms of that is interpreter start plus
 * importing the whole yt-dlp module graph before anything touches the network.
 * Resolving inside a process that has already imported it costs ~1.05 s
 * (measured on dev, yt-dlp 2026.10.26). The pool exists because yt-dlp is not
 * thread-safe: a single worker would turn the warmer's four-way parallelism
 * into a queue, so throughput would fall while latency fell.
 *
 * Everything here degrades. No python, an unimportable binary, a child that
 * dies mid-request - the caller gets `unavailable` or `error` and `ytdlp.ts`
 * keeps its original spawn-per-track path.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createChildLogger } from '#lib/logging/index.js';
import { RESOLVE_WORKER_SCRIPT } from './ytdlp-worker.script.js';

const logger = createChildLogger({ module: 'MusicYtDlpWorker', logDomain: 'streams' });

export type WorkerOutcome =
	| { kind: 'url'; url: string; ext: string }
	| { kind: 'error'; message: string }
	| { kind: 'unavailable' };

export interface SpawnSpec {
	command: string;
	args: (binary: string) => string[];
}

/**
 * Six, not four: the warmer keeps four resolves in flight, and a listener's
 * request must not queue behind them. Slots beyond the warmer's parallelism
 * stay unspawned until something asks, so the extra ceiling costs nothing on
 * an idle box (~57 MB per live worker, measured).
 */
const DEFAULT_SIZE = 6;
const MAX_SIZE = 8;
const START_TIMEOUT_MS = 15_000;
/** Bumped when the embedded script changes, so a box rewrites its copy. */
const SCRIPT_VERSION = 1;

const PYTHON = process.env.MUSIC_RESOLVER_PYTHON ?? 'python3';
const SCRIPT_PATH = path.resolve(process.env.DATA_DIR ?? 'data', 'tools', 'resolve-worker.py');

function configuredSize(): number {
	const raw = Number(process.env.MUSIC_RESOLVER_WORKERS ?? DEFAULT_SIZE);
	if (!Number.isFinite(raw) || raw < 0) return DEFAULT_SIZE;
	return Math.min(Math.floor(raw), MAX_SIZE);
}

interface Reply {
	id?: number;
	url?: string;
	ext?: string;
	error?: string;
	ready?: boolean;
	version?: string;
}

/** One child process, one request at a time. */
class WorkerProcess {
	private readonly child: ChildProcessWithoutNullStreams;
	private buffer = '';
	private pending: { id: number; settle: (reply: Reply | null) => void } | null = null;
	private noteReady: (ok: boolean) => void = () => {};
	private nextId = 1;
	private settled = false;
	readonly ready: Promise<boolean>;
	dead = false;
	version: string | null = null;

	constructor(spec: SpawnSpec, binary: string) {
		this.ready = new Promise((resolve) => {
			this.noteReady = (ok) => {
				if (this.settled) return;
				this.settled = true;
				resolve(ok);
			};
		});

		this.child = spawn(spec.command, spec.args(binary), { stdio: ['pipe', 'pipe', 'pipe'] });
		this.child.stdout.setEncoding('utf8');
		this.child.stdout.on('data', (chunk: string) => this.onData(chunk));
		this.child.stderr.setEncoding('utf8');
		this.child.stderr.on('data', (chunk: string) =>
			logger.debug({ chunk: chunk.trim().slice(0, 400) }, '[MusicYtDlpWorker] worker stderr')
		);
		this.child.on('error', (error) => this.die(error.message));
		this.child.on('exit', (code) => this.die(`worker exited (${code ?? 'signal'})`));
		this.child.stdin.on('error', (error) => this.die(error.message));

		setTimeout(() => this.noteReady(false), START_TIMEOUT_MS).unref();
	}

	private die(reason: string): void {
		if (this.dead) return;
		this.dead = true;
		this.noteReady(false);
		const pending = this.pending;
		this.pending = null;
		if (pending) {
			logger.debug({ reason }, '[MusicYtDlpWorker] request lost with its worker');
			pending.settle(null);
		}
	}

	private onData(chunk: string): void {
		this.buffer += chunk;
		let newline = this.buffer.indexOf('\n');
		while (newline >= 0) {
			const line = this.buffer.slice(0, newline).trim();
			this.buffer = this.buffer.slice(newline + 1);
			newline = this.buffer.indexOf('\n');
			if (!line) continue;

			let reply: Reply;
			try {
				reply = JSON.parse(line) as Reply;
			} catch {
				logger.debug({ line: line.slice(0, 200) }, '[MusicYtDlpWorker] unreadable worker line');
				continue;
			}

			if (reply.ready !== undefined) {
				this.version = reply.version ?? null;
				this.noteReady(reply.ready === true);
				continue;
			}

			const pending = this.pending;
			if (pending && reply.id === pending.id) {
				this.pending = null;
				pending.settle(reply);
			}
		}
	}

	request(videoId: string, timeoutMs: number): Promise<Reply | null> {
		if (this.dead) return Promise.resolve(null);
		const id = this.nextId++;
		return new Promise((resolve) => {
			const timer = setTimeout(() => {
				this.pending = null;
				resolve(null);
			}, timeoutMs);
			this.pending = {
				id,
				settle: (reply) => {
					clearTimeout(timer);
					resolve(reply);
				}
			};
			this.child.stdin.write(`${JSON.stringify({ id, videoId })}\n`);
		});
	}

	kill(): void {
		this.dead = true;
		const pending = this.pending;
		this.pending = null;
		if (pending) pending.settle(null);
		try {
			this.child.kill('SIGKILL');
		} catch {
			// Already gone.
		}
	}
}

interface Engine {
	busy: boolean;
	worker: WorkerProcess | null;
	binary: string | null;
}

/**
 * Fixed-size pool over a spawn spec.
 *
 * Kept as a class with an injected command so the protocol, the concurrency
 * ceiling, the timeout and the restart-after-death path can be tested without
 * python or a network.
 */
export class ResolverPool {
	private readonly engines: Engine[] = [];
	private readonly waiters: Array<() => void> = [];

	constructor(
		private readonly spec: SpawnSpec,
		private readonly size: number
	) {}

	private async acquire(): Promise<Engine> {
		for (;;) {
			const free = this.engines.find((engine) => !engine.busy);
			if (free) {
				free.busy = true;
				return free;
			}
			if (this.engines.length < this.size) {
				const engine: Engine = { busy: true, worker: null, binary: null };
				this.engines.push(engine);
				return engine;
			}
			await new Promise<void>((resolve) => this.waiters.push(resolve));
		}
	}

	/**
	 * One spawn at a time.
	 *
	 * Six python processes importing yt-dlp together on a four-core box steal
	 * the CPU from the resolve they were started for: measured 4.16 s for a
	 * cold first play when the warmer's workers all imported at once, against
	 * ~2.0 s when they start one after another.
	 */
	private starting: Promise<void> = Promise.resolve();

	private async startWorker(binary: string): Promise<WorkerProcess | null> {
		let release: () => void = () => {};
		const previous = this.starting;
		this.starting = new Promise<void>((resolve) => {
			release = resolve;
		});
		await previous;
		try {
			const worker = new WorkerProcess(this.spec, binary);
			const started = await worker.ready;
			if (!started || worker.dead) {
				worker.kill();
				return null;
			}
			logger.info({ version: worker.version }, '[MusicYtDlpWorker] resolver worker ready');
			return worker;
		} finally {
			release();
		}
	}

	/**
	 * Bring `count` workers up while nothing is waiting on them, so the first
	 * listener after a restart does not pay an interpreter start.
	 */
	async prewarm(binary: string, count: number): Promise<void> {
		const target = Math.min(count, this.size);
		while (this.engines.length < target) {
			this.engines.push({ busy: false, worker: null, binary: null });
		}
		for (const engine of this.engines.slice(0, target)) {
			if (engine.worker && !engine.worker.dead) continue;
			engine.busy = true;
			try {
				const worker = await this.startWorker(binary);
				if (!worker) return;
				engine.worker = worker;
				engine.binary = binary;
			} finally {
				engine.busy = false;
				this.waiters.shift()?.();
			}
		}
	}

	async resolve(binary: string, videoId: string, timeoutMs: number): Promise<WorkerOutcome> {
		const engine = await this.acquire();
		try {
			if (engine.worker && engine.binary !== binary) {
				engine.worker.kill();
				engine.worker = null;
			}

			if (!engine.worker || engine.worker.dead) {
				const worker = await this.startWorker(binary);
				if (!worker) return { kind: 'unavailable' };
				engine.worker = worker;
				engine.binary = binary;
			}

			const reply = await engine.worker.request(videoId, timeoutMs);
			if (!reply) {
				engine.worker.kill();
				engine.worker = null;
				return { kind: 'error', message: 'resolver worker did not answer' };
			}
			if (reply.error) return { kind: 'error', message: reply.error };
			if (!reply.url || !reply.ext) return { kind: 'error', message: 'no audio url returned' };
			return { kind: 'url', url: reply.url, ext: reply.ext };
		} finally {
			engine.busy = false;
			this.waiters.shift()?.();
		}
	}

	close(): void {
		for (const engine of this.engines) {
			engine.worker?.kill();
			engine.worker = null;
		}
		this.engines.length = 0;
		while (this.waiters.length > 0) this.waiters.shift()?.();
	}
}

let pool: ResolverPool | null = null;
let disabled = false;
let scriptReady: Promise<boolean> | null = null;

/** Drops a copy of the embedded script into the data directory. */
function ensureScript(): Promise<boolean> {
	scriptReady ??= (async () => {
		try {
			const body = `# version ${SCRIPT_VERSION}\n${RESOLVE_WORKER_SCRIPT.trimStart()}`;
			const existing = await readFile(SCRIPT_PATH, 'utf8').catch(() => null);
			if (existing === body) return true;
			await mkdir(path.dirname(SCRIPT_PATH), { recursive: true });
			await writeFile(SCRIPT_PATH, body, { mode: 0o644 });
			logger.info({ path: SCRIPT_PATH }, '[MusicYtDlpWorker] wrote the resolver worker script');
			return true;
		} catch (error) {
			logger.warn(
				{ err: error instanceof Error ? error.message : String(error) },
				'[MusicYtDlpWorker] could not write the resolver worker script'
			);
			return false;
		}
	})();
	return scriptReady;
}

/**
 * Resolve one video through the shared pool.
 *
 * `unavailable` means this box cannot run the pool at all and the caller must
 * fall back to spawning yt-dlp; `error` means the worker was there and this
 * particular resolve failed, which is the same answer as a failed spawn.
 */
export async function resolveViaWorker(
	binary: string,
	videoId: string,
	timeoutMs: number
): Promise<WorkerOutcome> {
	if (disabled || configuredSize() === 0) return { kind: 'unavailable' };
	if (!(await ensureScript())) {
		disabled = true;
		return { kind: 'unavailable' };
	}

	if (!pool) {
		pool = new ResolverPool(
			{ command: PYTHON, args: (target) => [SCRIPT_PATH, target] },
			configuredSize()
		);
		process.once('exit', () => pool?.close());
	}

	const outcome = await pool.resolve(binary, videoId, timeoutMs);
	if (outcome.kind === 'unavailable') {
		disabled = true;
		logger.warn(
			'[MusicYtDlpWorker] resolver pool unavailable; each track will spawn yt-dlp instead'
		);
	}
	return outcome;
}

/**
 * Start `count` workers ahead of the first request.
 *
 * Best-effort and non-blocking: a box with no yt-dlp yet answers `null` from
 * `installedYtDlpPath()` and simply spawns on demand instead.
 */
export async function prewarmResolverPool(binary: string, count = 2): Promise<void> {
	if (disabled || configuredSize() === 0) return;
	if (!(await ensureScript())) return;

	if (!pool) {
		pool = new ResolverPool(
			{ command: PYTHON, args: (target) => [SCRIPT_PATH, target] },
			configuredSize()
		);
		process.once('exit', () => pool?.close());
	}

	await pool.prewarm(binary, count);
}

/** Test and shutdown hook. */
export function closeResolverPool(): void {
	pool?.close();
	pool = null;
}
