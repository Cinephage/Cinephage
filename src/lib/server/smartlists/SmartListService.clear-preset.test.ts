import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { createTestDb, destroyTestDb, type TestDatabase } from '../../../test/db-helper.js';
import { smartLists } from '#lib/server/db/schema.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	},
	initializeDatabase: vi.fn().mockResolvedValue(undefined)
}));

vi.mock('./presets/PresetService.js', () => ({
	presetService: {
		getPreset: (id: string) =>
			id === 'imdb-top'
				? { id: 'imdb-top', provider: 'imdb-list', config: { listId: 'ls060044601' } }
				: undefined,
		getListUrl: () => undefined
	}
}));

vi.mock('#lib/server/tmdb.js', () => ({ tmdb: {} }));

const { SmartListService } = await import('./SmartListService.js');

afterAll(() => {
	destroyTestDb(testDb);
});

async function insertPresetList(): Promise<string> {
	const id = randomUUID();
	await testDb.db.insert(smartLists).values({
		id,
		name: 'Preset list',
		mediaType: 'movie',
		filters: {},
		listSourceType: 'external-json',
		presetId: 'imdb-top',
		presetProvider: 'imdb-list',
		presetSettings: { listId: 'ls060044601' },
		externalSourceConfig: {}
	});
	return id;
}

async function readList(id: string) {
	const [row] = await testDb.db.select().from(smartLists).where(eq(smartLists.id, id));
	return row;
}

describe('SmartListService.updateSmartList preset clearing', () => {
	let id: string;

	beforeEach(async () => {
		id = await insertPresetList();
	});

	it('clears presetId and presetProvider when they are sent as null', async () => {
		await SmartListService.getInstance().updateSmartList(id, {
			presetId: null,
			presetProvider: null,
			externalSourceConfig: { url: 'https://example.com/list.json' }
		});

		const row = await readList(id);
		expect(row.presetId).toBeNull();
		expect(row.presetProvider).toBeNull();
		expect(row.presetSettings).toEqual({});
		expect(row.externalSourceConfig).toEqual({ url: 'https://example.com/list.json' });
	});

	it('validates the custom URL, not the old preset, once the preset is cleared', async () => {
		await expect(
			SmartListService.getInstance().updateSmartList(id, {
				presetId: null,
				externalSourceConfig: {}
			})
		).rejects.toThrow('JSON URL is required for custom external lists');

		const row = await readList(id);
		expect(row.presetId).toBe('imdb-top');
	});

	it('keeps the stored preset when presetId is omitted', async () => {
		await SmartListService.getInstance().updateSmartList(id, { name: 'Renamed' });

		const row = await readList(id);
		expect(row.name).toBe('Renamed');
		expect(row.presetId).toBe('imdb-top');
		expect(row.presetProvider).toBe('imdb-list');
		expect(row.presetSettings).toEqual({ listId: 'ls060044601' });
	});
});
