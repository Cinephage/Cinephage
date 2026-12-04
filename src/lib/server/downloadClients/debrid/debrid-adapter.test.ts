import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDebridAdapter, isDebridError, type RealDebridAdapter } from './debrid-adapter';

const RD_TOKEN = 'rd-secret-token';
const TB_TOKEN = 'tb-secret-token';
const DL_TOKEN = 'dl-secret-token';
const AD_TOKEN = 'ad-secret-token';
const PM_TOKEN = 'pm-secret-token';
const json = (body: unknown, status = 200, headers?: HeadersInit) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { 'content-type': 'application/json', ...headers }
	});
const capability = (token: string) => ({
	storedClientId: `client-${token.slice(0, 2)}`,
	tokenLoader: async () => token
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe('debrid provider adapters', () => {
	it('runs the complete Real-Debrid contract with late auth and all-file selection', async () => {
		const calls: Array<{ url: string; init?: RequestInit }> = [];
		let selected = false;
		const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input);
			calls.push({ url, init });
			if (url.endsWith('/user')) return json({ id: 1, username: 'user' });
			if (url.includes('/torrents?')) return json([{ id: 'rd-1', hash: 'a'.repeat(40) }]);
			if (url.endsWith('/torrents/addMagnet')) return json({ id: 'rd-1' }, 201);
			if (url.includes('/selectFiles/')) {
				selected = true;
				return new Response(null, { status: 204 });
			}
			if (url.includes('/torrents/info/'))
				return json({
					id: 'rd-1',
					status: selected ? 'downloaded' : 'waiting_files_selection',
					progress: selected ? 100 : 0,
					links: selected ? ['https://provider.test/intermediate'] : [],
					files: [{ id: 1, path: '/Movie.mkv', bytes: 10, selected: selected ? 1 : 0 }]
				});
			if (url.includes('/torrents/instantavailability/')) {
				const body: Record<string, unknown> = {};
				body['A'.repeat(40)] = {
					rd: [{ 1: { filename: '/Movie.2026.1080p.ESP.mkv', filesize: 100 } }]
				};
				return json(body, 200);
			}
			if (url.endsWith('/unrestrict/link'))
				return json({ download: 'https://cdn.test/movie', filename: 'Movie.mkv', filesize: 10 });
			if (url.includes('/torrents/delete/')) return new Response(null, { status: 204 });
			return json({}, 404);
		});
		vi.stubGlobal('fetch', fetch);

		const adapter = createDebridAdapter('realdebrid', capability(RD_TOKEN)) as RealDebridAdapter;
		await expect(adapter.testCredentials()).resolves.toMatchObject({ accountId: '1' });
		await expect(adapter.findByInfoHash('a'.repeat(40))).resolves.toBe('rd-1');
		await expect(
			adapter.submit({ kind: 'magnet', magnet: 'magnet:?xt=urn:btih:demo' })
		).resolves.toEqual({ providerItemId: 'rd-1' });
		await expect(adapter.inspect('rd-1')).resolves.toMatchObject({
			readiness: 'ready',
			files: [{ providerFileId: '1', name: 'Movie.mkv' }]
		});
		await expect(adapter.resolveFreshLink('rd-1', '1')).resolves.toEqual({
			url: 'https://cdn.test/movie',
			filename: 'Movie.mkv',
			sizeBytes: 10
		});
		await expect(adapter.checkInstantFiles?.('a'.repeat(40))).resolves.toEqual([
			{
				providerFileId: '1',
				path: '/Movie.2026.1080p.ESP.mkv',
				name: 'Movie.2026.1080p.ESP.mkv',
				sizeBytes: 100
			}
		]);
		await expect(adapter.delete('rd-1')).resolves.toEqual({ outcome: 'deleted' });
		expect(calls.every((call) => call.init?.redirect === 'manual')).toBe(true);
		expect(
			calls.every(
				(call) => new Headers(call.init?.headers).get('authorization') === `Bearer ${RD_TOKEN}`
			)
		).toBe(true);
		expect(calls.find((call) => call.url.includes('/selectFiles/'))?.init?.body).toBe('files=all');
		expect(JSON.stringify(adapter)).not.toContain(RD_TOKEN);
	});

	it('runs the complete TorBox contract and keeps requestdl credentials query-only', async () => {
		const calls: Array<{ url: string; init?: RequestInit }> = [];
		const envelope = (data: unknown) => json({ success: true, error: null, detail: null, data });
		const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input);
			calls.push({ url, init });
			if (url.includes('/user/me')) return envelope({ id: 2, plan: 1 });
			if (url.includes('/createtorrent'))
				return envelope({ torrent_id: 7, hash: 'b'.repeat(40), auth_id: 'auth' });
			if (url.includes('/mylist'))
				return envelope([
					{
						id: 7,
						hash: 'b'.repeat(40),
						download_state: 'completed',
						download_finished: true,
						download_present: true,
						files: [{ id: 3, name: 'Show.S01E01.mkv', size: 20 }]
					}
				]);
			if (url.includes('/torrents/checkcached')) {
				return envelope([
					{
						hash: 'b'.repeat(40),
						cached: true,
						files: [
							{ id: 11, name: 'Pack/Show.S01.ENG.mkv', size: 5 },
							{ id: 12, name: 'Pack/Show.S01.ESP.mkv', size: 5 }
						]
					}
				]);
			}
			if (url.includes('/requestdl')) return envelope('https://cdn.test/episode');
			if (url.includes('/controltorrent')) return envelope(null);
			return json({}, 404);
		});
		vi.stubGlobal('fetch', fetch);

		const adapter = createDebridAdapter('torbox', capability(TB_TOKEN));
		await expect(adapter.testCredentials()).resolves.toMatchObject({ accountId: '2' });
		await expect(adapter.findByInfoHash('b'.repeat(40))).resolves.toBe('7');
		await expect(
			adapter.submit({ kind: 'torrent', bytes: new Uint8Array([1]), filename: 'show.torrent' })
		).resolves.toEqual({ providerItemId: '7' });
		await expect(adapter.inspect('7')).resolves.toMatchObject({ readiness: 'ready' });
		await expect(adapter.checkInstantFiles?.('b'.repeat(40))).resolves.toMatchObject([
			{ providerFileId: '11', name: 'Show.S01.ENG.mkv' },
			{ providerFileId: '12', name: 'Show.S01.ESP.mkv' }
		]);
		await expect(adapter.resolveFreshLink('7', '3')).resolves.toEqual({
			url: 'https://cdn.test/episode'
		});
		await expect(adapter.delete('7')).resolves.toEqual({ outcome: 'deleted' });
		const direct = calls.find((call) => call.url.includes('/requestdl'))!;
		expect(direct.url).toContain(`token=${TB_TOKEN}`);
		expect(new Headers(direct.init?.headers).has('authorization')).toBe(false);
		expect(direct.url).toContain('zip_link=false');
		expect(calls.find((call) => call.url.includes('/controltorrent'))?.init?.body).toBe(
			JSON.stringify({ operation: 'delete', torrent_id: 7 })
		);
	});

	it('treats a cached TorBox item with present finished files as ready', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(async () =>
				json({
					success: true,
					error: null,
					detail: null,
					data: {
						id: 7,
						download_state: 'cached',
						download_finished: true,
						download_present: true,
						files: [{ id: 3, name: 'Movie.mkv', size: 20 }]
					}
				})
			)
		);

		const adapter = createDebridAdapter('torbox', capability(TB_TOKEN));
		await expect(adapter.inspect('7')).resolves.toMatchObject({
			providerState: 'cached',
			readiness: 'ready'
		});
	});

	it('retries safe reads but never retries an ambiguous submission', async () => {
		vi.spyOn(Math, 'random').mockReturnValue(0);
		let reads = 0;
		vi.stubGlobal(
			'fetch',
			vi.fn(async (input: string | URL | Request) => {
				if (String(input).endsWith('/user')) {
					reads++;
					return reads < 3 ? json({}, 503) : json({ id: 1, username: 'ok' });
				}
				return json({}, 500);
			})
		);
		const adapter = createDebridAdapter('realdebrid', capability(RD_TOKEN));
		await expect(adapter.testCredentials()).resolves.toMatchObject({ valid: true });
		expect(reads).toBe(3);
		await expect(
			adapter.submit({ kind: 'magnet', magnet: 'magnet:?xt=urn:btih:demo' })
		).rejects.toSatisfy(
			(error: unknown) => isDebridError(error) && error.kind === 'ambiguous_submission'
		);
		expect(
			vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes('/addMagnet'))
		).toHaveLength(1);
	});

	it('fails closed on redirects and malformed file metadata without leaking secrets', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => new Response(null, { status: 302 }))
		);
		const redirected = createDebridAdapter('realdebrid', capability(RD_TOKEN));
		await expect(redirected.testCredentials()).rejects.toSatisfy((error: unknown) => {
			expect(JSON.stringify(error)).not.toContain(RD_TOKEN);
			return isDebridError(error) && error.kind === 'redirect';
		});

		vi.stubGlobal(
			'fetch',
			vi.fn(async () =>
				json({
					id: 'rd-1',
					status: 'downloaded',
					links: ['https://provider.test/link'],
					files: [{ id: 1.5, path: '/Movie.mkv', bytes: 10, selected: 1 }]
				})
			)
		);
		const malformed = createDebridAdapter('realdebrid', capability(RD_TOKEN));
		await expect(malformed.inspect('rd-1')).rejects.toSatisfy(
			(error: unknown) => isDebridError(error) && error.kind === 'provider_contract'
		);
	});

	it('runs the complete Debrid-Link contract and resolves links from the file listing', async () => {
		const calls: Array<{ url: string; init?: RequestInit }> = [];
		const envelope = (value: unknown) => json({ success: true, value });
		const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input);
			calls.push({ url, init });
			if (url.endsWith('/account/infos'))
				return envelope({ username: 'user', email: 'user@test.local' });
			if (url.endsWith('/seedbox/add'))
				return envelope({ id: 'dl-1', hashString: 'c'.repeat(40), files: [] });
			if (url.includes('/seedbox/list?ids='))
				return envelope([
					{
						id: 'dl-1',
						hashString: 'c'.repeat(40),
						downloaded: true,
						downloadPercent: 100,
						files: [{ id: 9, name: 'Movie.mkv', size: 10, downloadUrl: 'https://cdn.test/movie' }]
					}
				]);
			if (url.includes('/seedbox/list?perPage='))
				return envelope([{ id: 'dl-1', hashString: 'c'.repeat(40) }]);
			if (url.includes('/seedbox/dl-1/remove')) return envelope(['dl-1']);
			return json({}, 404);
		});
		vi.stubGlobal('fetch', fetch);

		const adapter = createDebridAdapter('debridlink', capability(DL_TOKEN));
		await expect(adapter.testCredentials()).resolves.toMatchObject({
			accountId: 'user',
			accountLabel: 'user@test.local'
		});
		await expect(adapter.findByInfoHash('c'.repeat(40))).resolves.toBe('dl-1');
		await expect(
			adapter.submit({ kind: 'magnet', magnet: 'magnet:?xt=urn:btih:demo' })
		).resolves.toEqual({ providerItemId: 'dl-1' });
		await expect(adapter.inspect('dl-1')).resolves.toMatchObject({
			readiness: 'ready',
			files: [{ providerFileId: '9', name: 'Movie.mkv' }]
		});
		await expect(adapter.resolveFreshLink('dl-1', '9')).resolves.toEqual({
			url: 'https://cdn.test/movie',
			filename: 'Movie.mkv',
			sizeBytes: 10
		});
		expect(adapter.checkInstantFiles).toBeUndefined();
		await expect(adapter.delete('dl-1')).resolves.toEqual({ outcome: 'deleted' });
		expect(
			calls.every(
				(call) => new Headers(call.init?.headers).get('authorization') === `Bearer ${DL_TOKEN}`
			)
		).toBe(true);
		expect(
			JSON.parse(calls.find((call) => call.url.endsWith('/seedbox/add'))!.init!.body as string)
		).toEqual({ url: 'magnet:?xt=urn:btih:demo', async: true });
		expect(JSON.stringify(adapter)).not.toContain(DL_TOKEN);
	});

	it('normalizes Debrid-Link authentication/terminal errors and an empty delete as already_absent', async () => {
		const responses = [
			json({ success: false, error: 'badToken' }, 200),
			json({ success: false, error: 'maxTorrent' }, 200),
			json({ success: true, value: [] }, 200)
		];
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => responses.shift()!)
		);
		const adapter = createDebridAdapter('debridlink', capability(DL_TOKEN));
		await expect(adapter.testCredentials()).rejects.toSatisfy(
			(error: unknown) => isDebridError(error) && error.kind === 'authentication'
		);
		await expect(
			adapter.submit({ kind: 'magnet', magnet: 'magnet:?xt=urn:btih:demo' })
		).rejects.toSatisfy((error: unknown) => isDebridError(error) && error.kind === 'terminal');
		await expect(adapter.delete('dl-1')).resolves.toEqual({ outcome: 'already_absent' });
	});

	it('runs the complete AllDebrid contract, flattening the file tree and using a caller-supplied hash lookup', async () => {
		const calls: Array<{ url: string; init?: RequestInit }> = [];
		const envelope = (data: unknown) => json({ status: 'success', data });
		const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input);
			calls.push({ url, init });
			if (url.endsWith('/v4/user'))
				return envelope({ user: { username: 'user', email: 'user@test.local' } });
			if (url.endsWith('/v4/magnet/upload'))
				return envelope({
					magnets: [{ magnet: 'magnet:?xt=urn:btih:demo', hash: 'd'.repeat(40), id: 42 }]
				});
			if (url.endsWith('/v4.1/magnet/status'))
				return envelope({
					magnets: [
						{
							id: 42,
							filename: 'Movie',
							status: 'Ready',
							statusCode: 4,
							files: [
								{
									n: 'Movie',
									e: [{ n: 'Movie.mkv', s: 10, l: 'https://alldebrid.com/f/abc' }]
								}
							]
						}
					]
				});
			if (url.endsWith('/v4/link/unlock'))
				return envelope({ link: 'https://cdn.test/movie', filename: 'Movie.mkv', filesize: 10 });
			if (url.endsWith('/v4/magnet/delete'))
				return envelope({ message: 'Magnet was successfully deleted' });
			return json({}, 404);
		});
		vi.stubGlobal('fetch', fetch);

		const hashLookup = vi.fn(async () => '42');
		const adapter = createDebridAdapter('alldebrid', {
			storedClientId: 'client-ad',
			tokenLoader: async () => AD_TOKEN,
			findStoredProviderItemId: hashLookup
		});
		await expect(adapter.testCredentials()).resolves.toMatchObject({
			accountId: 'user',
			accountLabel: 'user@test.local'
		});
		await expect(adapter.findByInfoHash('d'.repeat(40))).resolves.toBe('42');
		expect(hashLookup).toHaveBeenCalledWith('d'.repeat(40));
		await expect(
			adapter.submit({ kind: 'magnet', magnet: 'magnet:?xt=urn:btih:demo' })
		).resolves.toEqual({ providerItemId: '42' });
		await expect(adapter.inspect('42')).resolves.toMatchObject({
			readiness: 'ready',
			files: [
				{
					providerFileId: 'https://alldebrid.com/f/abc',
					name: 'Movie.mkv',
					path: 'Movie/Movie.mkv'
				}
			]
		});
		await expect(adapter.resolveFreshLink('42', 'https://alldebrid.com/f/abc')).resolves.toEqual({
			url: 'https://cdn.test/movie',
			filename: 'Movie.mkv',
			sizeBytes: 10
		});
		expect(adapter.checkInstantFiles).toBeUndefined();
		await expect(adapter.delete('42')).resolves.toEqual({ outcome: 'deleted' });
		expect(
			calls.every(
				(call) => new Headers(call.init?.headers).get('authorization') === `Bearer ${AD_TOKEN}`
			)
		).toBe(true);
		expect(JSON.stringify(adapter)).not.toContain(AD_TOKEN);
	});

	it('resolves AllDebrid findByInfoHash to null with no hash-lookup capability supplied', async () => {
		const adapter = createDebridAdapter('alldebrid', {
			storedClientId: 'client-ad',
			tokenLoader: async () => AD_TOKEN
		});
		await expect(adapter.findByInfoHash('d'.repeat(40))).resolves.toBeNull();
	});

	it('normalizes AllDebrid authentication/terminal errors and an invalid-id delete as already_absent', async () => {
		const responses = [
			json({ status: 'error', error: { code: 'AUTH_BAD_APIKEY', message: 'bad key' } }),
			json({ status: 'error', error: { code: 'MAGNET_TOO_MANY_ACTIVE', message: 'too many' } }),
			json({ status: 'error', error: { code: 'MAGNET_INVALID_ID', message: 'not found' } })
		];
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => responses.shift()!)
		);
		const adapter = createDebridAdapter('alldebrid', {
			storedClientId: 'client-ad',
			tokenLoader: async () => AD_TOKEN
		});
		await expect(adapter.testCredentials()).rejects.toSatisfy(
			(error: unknown) => isDebridError(error) && error.kind === 'authentication'
		);
		await expect(
			adapter.submit({ kind: 'magnet', magnet: 'magnet:?xt=urn:btih:demo' })
		).rejects.toSatisfy((error: unknown) => isDebridError(error) && error.kind === 'terminal');
		await expect(adapter.delete('42')).resolves.toEqual({ outcome: 'already_absent' });
	});

	it('runs the complete Premiumize contract, recursing folders and using a caller-supplied hash lookup', async () => {
		const calls: Array<{ url: string; init?: RequestInit }> = [];
		const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input);
			calls.push({ url, init });
			if (url.endsWith('/account/info')) return json({ status: 'success', customer_id: 'cust-1' });
			if (url.endsWith('/transfer/create')) return json({ status: 'success', id: 'pm-1' });
			if (url.endsWith('/transfer/list'))
				return json({
					status: 'success',
					transfers: [{ id: 'pm-1', status: 'finished', folder_id: 'f1', progress: 1 }]
				});
			if (url.includes('/folder/list?id=f1'))
				return json({
					status: 'success',
					content: [
						{ type: 'file', id: 'file1', name: 'Movie.mkv', size: 10 },
						{ type: 'folder', id: 'f2', name: 'Extras' }
					]
				});
			if (url.includes('/folder/list?id=f2'))
				return json({
					status: 'success',
					content: [{ type: 'file', id: 'file2', name: 'Trailer.mkv', size: 5 }]
				});
			if (url.includes('/item/details?id=file1'))
				return json({
					status: 'success',
					link: 'https://cdn.test/movie',
					name: 'Movie.mkv',
					size: 10
				});
			if (url.endsWith('/transfer/delete')) return json({ status: 'success' });
			return json({}, 404);
		});
		vi.stubGlobal('fetch', fetch);

		const hashLookup = vi.fn(async () => 'pm-1');
		const adapter = createDebridAdapter('premiumize', {
			storedClientId: 'client-pm',
			tokenLoader: async () => PM_TOKEN,
			findStoredProviderItemId: hashLookup
		});
		await expect(adapter.testCredentials()).resolves.toMatchObject({ accountId: 'cust-1' });
		await expect(adapter.findByInfoHash('e'.repeat(40))).resolves.toBe('pm-1');
		expect(hashLookup).toHaveBeenCalledWith('e'.repeat(40));
		await expect(
			adapter.submit({ kind: 'magnet', magnet: 'magnet:?xt=urn:btih:demo' })
		).resolves.toEqual({ providerItemId: 'pm-1' });
		await expect(adapter.inspect('pm-1')).resolves.toMatchObject({
			readiness: 'ready',
			files: [
				{ providerFileId: 'file1', name: 'Movie.mkv', path: 'Movie.mkv' },
				{ providerFileId: 'file2', name: 'Trailer.mkv', path: 'Extras/Trailer.mkv' }
			]
		});
		await expect(adapter.resolveFreshLink('pm-1', 'file1')).resolves.toEqual({
			url: 'https://cdn.test/movie',
			filename: 'Movie.mkv',
			sizeBytes: 10
		});
		await expect(adapter.delete('pm-1')).resolves.toEqual({ outcome: 'deleted' });
		expect(
			calls.every(
				(call) => new Headers(call.init?.headers).get('authorization') === `Bearer ${PM_TOKEN}`
			)
		).toBe(true);
		expect(JSON.stringify(adapter)).not.toContain(PM_TOKEN);
	});

	it('resolves Premiumize findByInfoHash to null with no hash-lookup capability supplied', async () => {
		const adapter = createDebridAdapter('premiumize', {
			storedClientId: 'client-pm',
			tokenLoader: async () => PM_TOKEN
		});
		await expect(adapter.findByInfoHash('e'.repeat(40))).resolves.toBeNull();
	});

	it('normalizes Premiumize authentication/terminal errors and a not-found delete as already_absent', async () => {
		const responses = [
			json({ status: 'error', code: 'authentication_failed', message: 'bad key' }),
			json({ status: 'error', code: 'invalid_request', message: 'bad request' }),
			json({ status: 'error', code: 'not_found', message: 'not found' })
		];
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => responses.shift()!)
		);
		const adapter = createDebridAdapter('premiumize', {
			storedClientId: 'client-pm',
			tokenLoader: async () => PM_TOKEN
		});
		await expect(adapter.testCredentials()).rejects.toSatisfy(
			(error: unknown) => isDebridError(error) && error.kind === 'authentication'
		);
		await expect(
			adapter.submit({ kind: 'magnet', magnet: 'magnet:?xt=urn:btih:demo' })
		).rejects.toSatisfy((error: unknown) => isDebridError(error) && error.kind === 'terminal');
		await expect(adapter.delete('pm-1')).resolves.toEqual({ outcome: 'already_absent' });
	});

	it('normalizes authentication and TorBox terminal/delete outcomes', async () => {
		const responses = [
			json({ success: false, error: 'BAD_TOKEN', detail: TB_TOKEN, data: null }, 403),
			json({ success: false, error: 'MONTHLY_LIMIT', detail: TB_TOKEN, data: null }, 400),
			json({ success: false, error: 'ITEM_NOT_FOUND', detail: TB_TOKEN, data: null }, 404)
		];
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => responses.shift()!)
		);
		const adapter = createDebridAdapter('torbox', capability(TB_TOKEN));
		await expect(adapter.testCredentials()).rejects.toSatisfy(
			(error: unknown) => isDebridError(error) && error.kind === 'authentication'
		);
		await expect(
			adapter.submit({ kind: 'magnet', magnet: 'magnet:?xt=urn:btih:demo' })
		).rejects.toSatisfy((error: unknown) => isDebridError(error) && error.kind === 'terminal');
		await expect(adapter.delete('7')).resolves.toEqual({ outcome: 'already_absent' });
	});
});
