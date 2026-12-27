import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { setUpJellyfin } from './jellyfin-setup.js';

/** The part of Jellyfin's API its first start goes through. */
class FakeJellyfin {
	wizardDone = false;
	user: { Name: string; Password: string } | null = null;
	libraries: Array<{ name: string; type: string; path: string }> = [];
	keys: Array<{ AppName: string; AccessToken: string }> = [];
	startingAnswers = 0;
	/** How many libraries there were each time a scan was asked for. */
	scans: number[] = [];
	scanStatus = 204;
	calls: string[] = [];
	private server: Server | null = null;

	async start(): Promise<string> {
		this.server = createServer((request, response) => {
			let raw = '';
			request.on('data', (chunk) => (raw += chunk));
			request.on('end', () => {
				const url = new URL(request.url ?? '/', 'http://jellyfin');
				this.calls.push(`${request.method} ${url.pathname}`);
				const [status, body] = this.answer(
					`${request.method} ${url.pathname}`,
					url.searchParams,
					raw ? JSON.parse(raw) : null,
					request.headers.authorization ?? ''
				);
				response.writeHead(status, { 'Content-Type': 'application/json' });
				response.end(body === undefined ? '' : JSON.stringify(body));
			});
		});
		await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve));
		return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
	}

	stop() {
		this.server?.closeAllConnections();
		this.server?.close();
	}

	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- whatever JSON was posted
	private answer(
		call: string,
		query: URLSearchParams,
		body: any,
		auth: string
	): [number, unknown?] {
		const signedIn = auth.includes('Token="session"');
		if (call === 'GET /System/Info/Public') {
			if (this.startingAnswers-- > 0) return [503];
			return [200, { StartupWizardCompleted: this.wizardDone }];
		}
		if (call.includes('/Startup/')) {
			if (this.wizardDone) return [401];
			if (call === 'GET /Startup/User') {
				this.user = { Name: 'root', Password: '' };
				return [200, this.user];
			}
			if (call === 'POST /Startup/User') {
				if (!this.user) return [500];
				this.user = body;
			}
			if (call === 'POST /Startup/Complete') this.wizardDone = true;
			return [204];
		}
		if (call === 'POST /Users/AuthenticateByName') {
			const known = body.Username === this.user?.Name && body.Pw === this.user?.Password;
			return known ? [200, { AccessToken: 'session' }] : [401];
		}
		if (!signedIn) return [401];
		if (call === 'GET /Library/VirtualFolders') {
			return [200, this.libraries.map(({ name, path }) => ({ Name: name, Locations: [path] }))];
		}
		if (call === 'POST /Library/VirtualFolders') {
			this.libraries.push({
				name: query.get('name')!,
				type: query.get('collectionType')!,
				path: body.LibraryOptions.PathInfos[0].Path
			});
			return [204];
		}
		if (call === 'POST /Library/Refresh') {
			this.scans.push(this.libraries.length);
			return [this.scanStatus];
		}
		if (call === 'GET /Auth/Keys') return [200, { Items: this.keys }];
		if (call === 'POST /Auth/Keys') {
			this.keys.push({ AppName: query.get('app')!, AccessToken: 'the-key' });
			return [204];
		}
		return [404];
	}
}

const folders = [
	{ name: 'Movies', path: '/data/media/movies', mediaType: 'movie' as const },
	{ name: 'TV Shows', path: '/data/media/tv', mediaType: 'tv' as const }
];

describe('setUpJellyfin', () => {
	let jellyfin: FakeJellyfin;
	afterEach(() => jellyfin?.stop());

	const run = (url: string, password = 'generated') =>
		setUpJellyfin({
			url: `${url}/`,
			username: 'admin',
			password,
			folders,
			readyTimeoutMs: 1000,
			pollMs: 5
		});

	it('creates the account, the libraries and a key once Jellyfin has started', async () => {
		jellyfin = new FakeJellyfin();
		jellyfin.startingAnswers = 2;
		const result = await run(await jellyfin.start());

		expect(result).toEqual({ success: true, apiKey: 'the-key' });
		expect(jellyfin.user).toEqual({ Name: 'admin', Password: 'generated' });
		expect(jellyfin.wizardDone).toBe(true);
		expect(jellyfin.libraries).toEqual([
			{ name: 'Movies', type: 'movies', path: '/data/media/movies' },
			{ name: 'TV Shows', type: 'tvshows', path: '/data/media/tv' }
		]);
	});

	it('has Jellyfin scan once all the libraries are there', async () => {
		jellyfin = new FakeJellyfin();
		await run(await jellyfin.start());
		expect(jellyfin.scans).toEqual([2]);
	});

	it('still succeeds when Jellyfin refuses to scan', async () => {
		jellyfin = new FakeJellyfin();
		jellyfin.scanStatus = 500;
		expect(await run(await jellyfin.start())).toEqual({ success: true, apiKey: 'the-key' });
	});

	it('adds nothing twice when it runs again', async () => {
		jellyfin = new FakeJellyfin();
		const url = await jellyfin.start();
		await run(url);
		expect(await run(url)).toEqual({ success: true, apiKey: 'the-key' });
		expect(jellyfin.libraries).toHaveLength(2);
		expect(jellyfin.keys).toHaveLength(1);
		expect(jellyfin.scans).toHaveLength(1);
	});

	it('leaves a Jellyfin alone that someone set up by hand', async () => {
		jellyfin = new FakeJellyfin();
		jellyfin.wizardDone = true;
		jellyfin.user = { Name: 'someone', Password: 'else' };
		expect(await run(await jellyfin.start())).toEqual({
			success: false,
			error: 'already-configured'
		});
		expect(jellyfin.libraries).toEqual([]);
	});

	it('says when Jellyfin does not start', async () => {
		jellyfin = new FakeJellyfin();
		jellyfin.startingAnswers = Infinity;
		const url = await jellyfin.start();
		const result = await setUpJellyfin({
			url,
			username: 'admin',
			password: 'x',
			folders,
			readyTimeoutMs: 30,
			pollMs: 10
		});
		expect(result).toEqual({ success: false, error: 'not-ready' });
	});
});
