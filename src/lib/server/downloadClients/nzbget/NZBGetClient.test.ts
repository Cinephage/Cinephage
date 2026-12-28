/**
 * The real NZBGet client against NZBGet's documented JSON-RPC answers.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { nzbgetGroup, nzbgetHistoryItem, stubNzbget } from '../../../../test/fixtures/nzbget';
import { NZBGetClient } from './NZBGetClient';

const client = new NZBGetClient({ host: 'localhost', port: 6789, useSsl: false });

afterEach(() => vi.unstubAllGlobals());

async function finished(overrides: Record<string, unknown>) {
	stubNzbget({ history: [nzbgetHistoryItem(overrides)] });
	const [download] = await client.getDownloads();
	return download;
}

describe('NZBGetClient history status', () => {
	it.each([
		'SUCCESS/ALL',
		'SUCCESS/UNPACK',
		'SUCCESS/PAR',
		'SUCCESS/HEALTH',
		'SUCCESS/GOOD',
		'SUCCESS/MARK'
	])('reports %s as completed', async (Status) => {
		expect(await finished({ Status })).toMatchObject({
			status: 'completed',
			progress: 1,
			canBeRemoved: true
		});
	});

	it.each([
		// A failed post-processing script, which may be a check on the files
		'WARNING/SCRIPT',
		'WARNING/SPACE',
		'WARNING/PASSWORD',
		'WARNING/DAMAGED',
		'WARNING/REPAIRABLE',
		'WARNING/HEALTH',
		'WARNING/SKIPPED',
		'DELETED/MANUAL',
		'DELETED/DUPE',
		'DELETED/COPY',
		'DELETED/GOOD',
		'FAILURE/PAR',
		'FAILURE/UNPACK',
		'FAILURE/MOVE',
		'FAILURE/SCAN',
		'FAILURE/BAD',
		'FAILURE/HEALTH',
		'FAILURE/FETCH',
		// Not values NZBGet documents
		'',
		'SOMETHING/NEW',
		'success/all'
	])('reports %s as an error', async (Status) => {
		expect(await finished({ Status })).toMatchObject({
			status: 'error',
			progress: 0,
			canBeRemoved: false
		});
	});

	// A URL that did not turn into a download has no folder and no size.
	it.each(['WARNING/SKIPPED', 'FAILURE/FETCH', 'FAILURE/SCAN', 'DELETED/MANUAL', 'DELETED/DUPE'])(
		'reports a URL item with %s as an error',
		async (Status) => {
			expect(await finished({ Kind: 'URL', Status, DestDir: '', FileSizeLo: 0 })).toMatchObject({
				status: 'error',
				canBeRemoved: false
			});
		}
	);

	// NZBGet keeps these hidden. The client does not ask for hidden items, but
	// the status rule holds for them too.
	it.each([
		['SUCCESS/HIDDEN', 'completed'],
		['SUCCESS/GOOD', 'completed'],
		['FAILURE/HIDDEN', 'error'],
		['FAILURE/BAD', 'error'],
		['DELETED/MANUAL', 'error'],
		['DELETED/DUPE', 'error']
	])('reports a DUP item with %s as %s', async (Status, status) => {
		expect(await finished({ Kind: 'DUP', Status })).toMatchObject({ status });
	});

	it('asks for the history without hidden items', async () => {
		const calls = stubNzbget({});

		await client.getDownloads();

		expect(calls.find((call) => call.method === 'history')?.params[0]).toBe(false);
	});

	it('reports a download still in the queue as active', async () => {
		stubNzbget({ listgroups: [nzbgetGroup()] });

		expect(await client.getDownloads()).toMatchObject([
			{ id: '8', status: 'downloading', progress: 0.5, canBeRemoved: false }
		]);
	});
});

describe('NZBGetClient completion time', () => {
	it('comes from HistoryTime', async () => {
		const { completedOn } = await finished({ HistoryTime: 1_798_292_321 });

		expect(completedOn).toEqual(new Date(1_798_292_321_000));
	});

	it.each([undefined, 0])('is left out when HistoryTime is %s', async (HistoryTime) => {
		expect((await finished({ HistoryTime })).completedOn).toBeUndefined();
	});
});

describe('NZBGetClient.addDownload', () => {
	const nzbFile = Buffer.from('<nzb></nzb>');

	it.each([
		['Example.Movie.2020.1080p-GRP', 'Example.Movie.2020.1080p-GRP.nzb'],
		['Example.Release.NZB', 'Example.Release.NZB'],
		[undefined, 'download.nzb']
	])('sends the title %s as the file name %s', async (title, fileName) => {
		const calls = stubNzbget({ append: 12 });

		await expect(client.addDownload({ nzbFile, title, category: 'movies' })).resolves.toBe('12');

		expect(calls).toMatchObject([{ method: 'append' }]);
		expect(calls[0].params.slice(0, 3)).toEqual([fileName, nzbFile.toString('base64'), 'movies']);
	});

	it('adds a URL under a name that NZBGet takes as an NZB', async () => {
		const calls = stubNzbget({ appendurl: 13 });
		const downloadUrl = 'https://indexer.example/get/1';

		await expect(
			client.addDownload({ downloadUrl, title: 'Example.Release', category: 'music' })
		).resolves.toBe('13');

		expect(calls).toMatchObject([{ method: 'appendurl' }]);
		expect(calls[0].params.slice(0, 3)).toEqual(['Example.Release.nzb', downloadUrl, 'music']);
	});
});

/** The answer to `config`: a list of name and value pairs. */
function config(options: Record<string, string>) {
	return Object.entries(options).map(([Name, Value]) => ({ Name, Value }));
}

describe('NZBGetClient configuration', () => {
	const folders = { MainDir: '/downloads', DestDir: '/downloads/completed' };

	it('reports the folder for finished downloads', async () => {
		stubNzbget({ version: '26.3', status: {}, config: config(folders) });

		await expect(client.getDefaultSavePath()).resolves.toBe('/downloads/completed');
		await expect(client.test()).resolves.toEqual({
			success: true,
			details: { version: '26.3', savePath: '/downloads/completed' }
		});
	});

	it('reports no folder when NZBGet names only its main folder', async () => {
		stubNzbget({ version: '26.3', status: {}, config: config({ MainDir: '/downloads' }) });

		await expect(client.getDefaultSavePath()).resolves.toBe('');
	});

	it('reads the news servers', async () => {
		stubNzbget({
			config: config({
				...folders,
				'Server1.Active': 'yes',
				'Server1.Name': 'main',
				'Server1.Host': 'news.example',
				'Server1.Port': '119',
				'Server1.Username': 'user',
				'Server1.Password': 'secret',
				'Server1.Encryption': 'no',
				'Server1.Connections': '20',
				'Server1.Level': '1'
			})
		});

		await expect(client.getNntpServers()).resolves.toEqual([
			{
				name: 'main',
				host: 'news.example',
				port: 119,
				useSsl: false,
				username: 'user',
				password: 'secret',
				maxConnections: 20,
				priority: 1,
				enabled: true
			}
		]);
	});
});

describe('NZBGetClient news server options', () => {
	/** What NZBGet needs to use a server at all. */
	const entry = (n: number): Record<string, string> => ({
		[`Server${n}.Host`]: `news${n}.example`,
		[`Server${n}.Port`]: '563',
		[`Server${n}.Connections`]: '8'
	});

	async function server(options: Record<string, string>) {
		stubNzbget({ config: config({ ...entry(1), 'Server1.Host': 'news.example', ...options }) });
		const [found] = await client.getNntpServers();
		return found;
	}

	it('uses TLS when Encryption is yes', async () => {
		expect((await server({ 'Server1.Encryption': 'yes' })).useSsl).toBe(true);
	});

	// NZBGet 26.3 masks both for its restricted user.
	it.each(['Username', 'Password'])(
		'leaves out a masked %s and switches the server off',
		async (option) => {
			const found = await server({
				'Server1.Active': 'yes',
				'Server1.Username': 'user',
				'Server1.Password': 'secret',
				[`Server1.${option}`]: '***'
			});

			expect(found).toMatchObject({ host: 'news.example', enabled: false });
			expect(found[option === 'Username' ? 'username' : 'password']).toBeUndefined();
		}
	);

	it('leaves out an empty password', async () => {
		const found = await server({ 'Server1.Username': 'user', 'Server1.Password': '' });

		expect(found.username).toBe('user');
		expect(found.password).toBeUndefined();
	});

	it('reads a server with Active yes as enabled', async () => {
		expect((await server({ 'Server1.Active': 'yes' })).enabled).toBe(true);
	});

	it('leaves out a server that NZBGet has switched off', async () => {
		expect(await server({ 'Server1.Active': 'no' })).toBeUndefined();
	});

	it('takes a server without an Active line as enabled, as NZBGet does', async () => {
		expect((await server({})).enabled).toBe(true);
	});

	it.each([
		['is no', { 'Server1.Encryption': 'no' }],
		['is missing', {}]
	])('has no TLS when Encryption %s', async (_form, options) => {
		expect((await server(options)).useSsl).toBe(false);
	});

	it.each(['Host', 'Port', 'Connections'])(
		'skips an entry without %s, which NZBGet refuses itself',
		async (missing) => {
			const options = { ...entry(1), ...entry(2) };
			delete options[`Server1.${missing}`];
			stubNzbget({ config: config(options) });

			const found = await client.getNntpServers();

			expect(found.map((server) => server.host)).toEqual(['news2.example']);
		}
	);
});

describe('NZBGetClient priority', () => {
	it.each([
		['force', 900],
		['high', 50],
		['normal', 0],
		[undefined, 0]
	] as const)('sends %s as %i', async (priority, value) => {
		const calls = stubNzbget({ append: 12 });

		await client.addDownload({ nzbFile: Buffer.from('<nzb></nzb>'), category: '', priority });

		expect(calls[0].params[3]).toBe(value);
	});
});
