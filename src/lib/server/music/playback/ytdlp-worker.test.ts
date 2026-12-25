import { describe, expect, it } from 'vitest';
import { ResolverPool, type SpawnSpec } from './ytdlp-worker.js';

/**
 * The worker protocol is exercised against a fake worker written in node, not
 * against python: what is under test here is framing, the timeout, the
 * concurrency ceiling and the restart after a death, none of which should
 * depend on yt-dlp being installed.
 */
const FAKE_WORKER = `
let buffer = '';
process.stdout.write(JSON.stringify({ ready: true, version: 'fake' }) + '\\n');
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf('\\n')) >= 0) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (!line) continue;
    const request = JSON.parse(line);
    if (request.videoId === 'die') process.exit(1);
    if (request.videoId === 'hang') continue;
    if (request.videoId === 'fail') {
      process.stdout.write(JSON.stringify({ id: request.id, error: 'no such video' }) + '\\n');
      continue;
    }
    process.stdout.write(
      JSON.stringify({ id: request.id, url: 'https://example.test/' + request.videoId, ext: 'm4a' }) + '\\n'
    );
  }
});
`;

function fakeSpec(): SpawnSpec {
	return { command: process.execPath, args: () => ['-e', FAKE_WORKER] };
}

describe('ResolverPool', () => {
	it('answers a resolve through a warm worker', async () => {
		const pool = new ResolverPool(fakeSpec(), 2);
		try {
			const outcome = await pool.resolve('yt-dlp', 'abc123', 2_000);
			expect(outcome).toEqual({ kind: 'url', url: 'https://example.test/abc123', ext: 'm4a' });
		} finally {
			pool.close();
		}
	});

	it('reports a worker error as an error, not as a missing pool', async () => {
		const pool = new ResolverPool(fakeSpec(), 1);
		try {
			const outcome = await pool.resolve('yt-dlp', 'fail', 2_000);
			expect(outcome).toEqual({ kind: 'error', message: 'no such video' });
		} finally {
			pool.close();
		}
	});

	it('times out a wedged worker and serves the next request from a new one', async () => {
		const pool = new ResolverPool(fakeSpec(), 1);
		try {
			const wedged = await pool.resolve('yt-dlp', 'hang', 150);
			expect(wedged.kind).toBe('error');

			const next = await pool.resolve('yt-dlp', 'after-timeout', 2_000);
			expect(next).toEqual({
				kind: 'url',
				url: 'https://example.test/after-timeout',
				ext: 'm4a'
			});
		} finally {
			pool.close();
		}
	});

	it('restarts after the worker process dies', async () => {
		const pool = new ResolverPool(fakeSpec(), 1);
		try {
			const died = await pool.resolve('yt-dlp', 'die', 2_000);
			expect(died.kind).toBe('error');

			const next = await pool.resolve('yt-dlp', 'after-death', 2_000);
			expect(next).toEqual({
				kind: 'url',
				url: 'https://example.test/after-death',
				ext: 'm4a'
			});
		} finally {
			pool.close();
		}
	});

	it('reports unavailable when the worker cannot start', async () => {
		const pool = new ResolverPool(
			{ command: '/nonexistent/definitely-not-a-binary', args: () => [] },
			1
		);
		try {
			const outcome = await pool.resolve('yt-dlp', 'abc123', 2_000);
			expect(outcome).toEqual({ kind: 'unavailable' });
		} finally {
			pool.close();
		}
	});

	it('prewarms workers so the first resolve does not pay a start', async () => {
		const pool = new ResolverPool(fakeSpec(), 2);
		try {
			await pool.prewarm('yt-dlp', 2);
			const outcome = await pool.resolve('yt-dlp', 'prewarmed', 2_000);
			expect(outcome).toEqual({
				kind: 'url',
				url: 'https://example.test/prewarmed',
				ext: 'm4a'
			});
		} finally {
			pool.close();
		}
	});

	it('serves more requests than there are workers', async () => {
		const pool = new ResolverPool(fakeSpec(), 2);
		try {
			const outcomes = await Promise.all(
				['a', 'b', 'c', 'd', 'e'].map((id) => pool.resolve('yt-dlp', id, 2_000))
			);
			expect(
				outcomes.map((outcome) => (outcome.kind === 'url' ? outcome.url : outcome.kind))
			).toEqual([
				'https://example.test/a',
				'https://example.test/b',
				'https://example.test/c',
				'https://example.test/d',
				'https://example.test/e'
			]);
		} finally {
			pool.close();
		}
	});
});
