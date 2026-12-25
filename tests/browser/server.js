/**
 * Starts the built app for the browser tests, on an empty database, with one
 * movie file on disk and a stand-in for TMDB. Nothing here reads the
 * developer's own .env, database or library.
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fakeFetch } from './fake-network.js';
import { LIBRARY_MOVIE } from './movies.js';
import { DATA_DIR, MOVIES_DIR, PORT, RUN_DIR } from './run-paths.js';

if (!existsSync(new URL('../../build/index.js', import.meta.url))) {
	console.error('No build found. Run `npm run build` before the browser tests.');
	process.exit(1);
}

/**
 * Library scans skip files under 10 MB (DOWNLOAD.MIN_SCAN_SIZE_BYTES). A WebM
 * file may end with a "Void" element, which players skip, so the clip in git
 * stays small.
 *
 * @param {Buffer} clip
 */
function padWebm(clip) {
	const padding = 11 * 1024 * 1024;
	const header = Buffer.alloc(9);
	header[0] = 0xec; // Void
	header.writeBigUInt64BE((1n << 56n) | BigInt(padding), 1);
	return Buffer.concat([clip, header, Buffer.alloc(padding)]);
}

rmSync(RUN_DIR, { recursive: true, force: true });
mkdirSync(DATA_DIR, { recursive: true });

const movieName = `${LIBRARY_MOVIE.title} (${LIBRARY_MOVIE.year})`;
const movieDir = join(MOVIES_DIR, `${movieName} {tmdb-${LIBRARY_MOVIE.id}}`);
mkdirSync(movieDir, { recursive: true });
writeFileSync(
	join(movieDir, `${movieName}.webm`),
	padWebm(readFileSync(new URL('./fixtures/clip.webm', import.meta.url)))
);

// These would point the app at a real database or another address.
for (const name of [
	'AUTH_DATABASE_URL',
	'DATABASE_URL',
	'ORIGIN',
	'BETTER_AUTH_URL',
	'PUBLIC_BASE_URL',
	'PROTOCOL_HEADER',
	'HOST_HEADER'
]) {
	delete process.env[name];
}
Object.assign(process.env, {
	// server.js loads .env; point it at a file that does not exist.
	DOTENV_CONFIG_PATH: join(RUN_DIR, 'no.env'),
	NODE_ENV: 'production',
	HOST: '127.0.0.1',
	PORT: String(PORT),
	DATA_DIR,
	BETTER_AUTH_SECRET: 'browser-tests-only-not-a-real-secret',
	LOG_LEVEL: process.env.LOG_LEVEL ?? 'warn'
});

globalThis.fetch = fakeFetch(globalThis.fetch);

await import('../../server.js');
