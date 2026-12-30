import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IndexerRecord } from '#lib/server/db/schema.js';
import { yamlDefinitionSchema } from '../schema/yamlDefinition';
import { UnifiedIndexer } from './UnifiedIndexer';

const { undiciFetch } = vi.hoisted(() => ({
	undiciFetch: vi.fn<(url: string, options: RequestInit) => Promise<Response>>()
}));

vi.mock('node:dns', () => ({
	promises: { lookup: async () => [{ address: '93.184.216.34', family: 4 }] }
}));
vi.mock('undici', async (importOriginal) => ({
	...(await importOriginal<typeof import('undici')>()),
	fetch: undiciFetch
}));
vi.mock('../status', () => ({
	getPersistentStatusTracker: () => ({ initialize: vi.fn() })
}));

const definition = yamlDefinitionSchema.parse({
	id: 'fixture',
	name: 'Fixture',
	protocol: 'usenet',
	links: ['https://tracker.example/'],
	legacylinks: ['https://former.example/'],
	caps: {},
	settings: [{ name: 'apikey', type: 'text', label: 'Key' }],
	search: { headers: { 'X-Api-Key': ['{{ .Config.apikey }}'] } }
});

function createIndexer(): UnifiedIndexer {
	const record = {
		id: crypto.randomUUID(),
		name: 'Fixture',
		definitionId: 'fixture',
		baseUrl: 'https://tracker.example/',
		enabled: true,
		alternateUrls: null,
		priority: 25
	} as unknown as IndexerRecord;
	return new UnifiedIndexer({ record, definition, settings: { apikey: 'SECRETKEY' } });
}

const sentHeaders = (call: number) => JSON.stringify(undiciFetch.mock.calls[call][1].headers);

describe('the API key header of a download', () => {
	beforeEach(() => {
		undiciFetch.mockReset().mockImplementation(async () => new Response('fixture NZB'));
	});

	it('goes to the indexer', async () => {
		expect(await createIndexer().downloadTorrent('https://tracker.example/dl/1')).toMatchObject({
			success: true
		});
		expect(sentHeaders(0)).toContain('SECRETKEY');
	});

	it.each(['https://other.example/x', 'https://former.example/x'])(
		'does not go to %s, whose file is still taken',
		async (url) => {
			expect(await createIndexer().downloadTorrent(url)).toMatchObject({ success: true });
			expect(sentHeaders(0)).not.toContain('SECRETKEY');
		}
	);

	it('does not follow a redirect to another host', async () => {
		undiciFetch.mockResolvedValueOnce(
			new Response(null, { status: 302, headers: { location: 'https://cdn.example/1' } })
		);
		expect(await createIndexer().downloadTorrent('https://dl.tracker.example/1')).toMatchObject({
			success: true
		});
		expect(sentHeaders(0)).toContain('SECRETKEY');
		expect(sentHeaders(1)).not.toContain('SECRETKEY');
	});
});
