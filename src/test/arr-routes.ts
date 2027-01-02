/**
 * The Radarr/Sonarr-compatible routes, called the way a client reaches them and
 * with the real ones of Cinephage behind them. The database and whatever goes out
 * to the network are for the test to mock.
 */

import { reroute } from '../hooks.js';

type Handler = (event: never) => Response | Promise<Response>;
export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
type Routes = [string, () => Promise<unknown>][];

const S = '/api/sonarr/api/v3';
const R = '/api/radarr/api/v3';
const API = '../routes/api';
const COMPAT_ROUTES: Routes = [
	[
		`${S}/config/downloadclient`,
		() => import(`${API}/sonarr/api/v3/config/downloadclient/+server.js`)
	],
	[`${S}/series/lookup`, () => import(`${API}/sonarr/api/v3/series/lookup/+server.js`)],
	[`${S}/series/:id`, () => import(`${API}/sonarr/api/v3/series/[id]/+server.js`)],
	[`${S}/series`, () => import(`${API}/sonarr/api/v3/series/+server.js`)],
	[`${S}/episode/monitor`, () => import(`${API}/sonarr/api/v3/episode/monitor/+server.js`)],
	[`${S}/episode`, () => import(`${API}/sonarr/api/v3/episode/+server.js`)],
	[`${S}/queue/details`, () => import(`${API}/sonarr/api/v3/queue/details/+server.js`)],
	[`${S}/queue`, () => import(`${API}/sonarr/api/v3/queue/+server.js`)],
	[`${S}/command`, () => import(`${API}/sonarr/api/v3/command/+server.js`)],
	[`${S}/rootfolder`, () => import(`${API}/sonarr/api/v3/rootfolder/+server.js`)],
	[`${S}/qualityprofile`, () => import(`${API}/sonarr/api/v3/qualityprofile/+server.js`)],
	[`${S}/tag`, () => import(`${API}/sonarr/api/v3/tag/+server.js`)],
	[`${S}/system/status`, () => import(`${API}/sonarr/api/v3/system/status/+server.js`)],
	[
		`${R}/config/downloadclient`,
		() => import(`${API}/radarr/api/v3/config/downloadclient/+server.js`)
	],
	[`${R}/movie/lookup/tmdb`, () => import(`${API}/radarr/api/v3/movie/lookup/tmdb/+server.js`)],
	[`${R}/movie/lookup`, () => import(`${API}/radarr/api/v3/movie/lookup/+server.js`)],
	[`${R}/movie/:id`, () => import(`${API}/radarr/api/v3/movie/[id]/+server.js`)],
	[`${R}/movie`, () => import(`${API}/radarr/api/v3/movie/+server.js`)],
	[`${R}/queue/details`, () => import(`${API}/radarr/api/v3/queue/details/+server.js`)],
	[`${R}/queue`, () => import(`${API}/radarr/api/v3/queue/+server.js`)],
	[`${R}/command`, () => import(`${API}/radarr/api/v3/command/+server.js`)],
	[`${R}/rootfolder`, () => import(`${API}/radarr/api/v3/rootfolder/+server.js`)],
	[`${R}/qualityprofile`, () => import(`${API}/radarr/api/v3/qualityprofile/+server.js`)],
	[`${R}/tag`, () => import(`${API}/radarr/api/v3/tag/+server.js`)],
	[`${R}/system/status`, () => import(`${API}/radarr/api/v3/system/status/+server.js`)]
];
/** Cinephage's own routes, which the compat routes call through event.fetch. */
const INTERNAL_ROUTES: Routes = [
	['/api/library/movies/:id', () => import(`${API}/library/movies/[id]/+server.js`)],
	['/api/library/movies', () => import(`${API}/library/movies/+server.js`)],
	['/api/library/series/:id', () => import(`${API}/library/series/[id]/+server.js`)],
	['/api/library/series', () => import(`${API}/library/series/+server.js`)],
	['/api/library/seasons/:id', () => import(`${API}/library/seasons/[id]/+server.js`)],
	['/api/library/episodes/batch', () => import(`${API}/library/episodes/batch/+server.js`)]
];

/** Once the mocks of a test are set up, so that none of its tests waits for them. */
export async function loadArrRoutes(): Promise<void> {
	await Promise.all([...COMPAT_ROUTES, ...INTERNAL_ROUTES].map(([, load]) => load()));
}

type Init = RequestInit & { role: string };

async function dispatch(routes: Routes, target: string, { role, ...init }: Init) {
	const url = new URL(target, 'http://localhost');
	// SvelteKit asks it first; clients write some paths in capitals.
	const path = await reroute({ url, fetch });
	for (const [pattern, load] of routes) {
		const names = [...pattern.matchAll(/:(\w+)/g)].map((match) => match[1]);
		const match = new RegExp(`^${pattern.replace(/:\w+/g, '([^/]+)')}$`).exec(path ?? url.pathname);
		if (!match) continue;
		const handler = ((await load()) as Partial<Record<Method, Handler>>)[
			(init.method ?? 'GET') as Method
		];
		if (!handler) return new Response(null, { status: 405 });
		const event = {
			url,
			request: new Request(url, init),
			params: Object.fromEntries(names.map((name, i) => [name, match[i + 1]])),
			locals: { user: { id: 'user', role } },
			fetch: (inner: string, options?: RequestInit) =>
				dispatch(INTERNAL_ROUTES, inner, { ...options, role })
		};
		try {
			return await handler(event as never);
		} catch (thrown) {
			const { status, body } = thrown as { status?: number; body?: unknown };
			if (!status) throw thrown;
			return Response.json(body, { status });
		}
	}
	return Response.json({ message: 'Not Found' }, { status: 404 });
}

/** One request of a client, matched and answered as SvelteKit would. */
export const callArrRoute = (path: string, init: Init): Promise<Response> =>
	dispatch(COMPAT_ROUTES, path, init);
