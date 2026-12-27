import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { syncSchema } from './schema-sync.js';

describe('schema of a new install', () => {
	let sqlite: Database.Database;

	beforeEach(() => {
		sqlite = new Database(':memory:');
	});

	afterEach(() => {
		sqlite.close();
	});

	const schemaObjects = () =>
		sqlite
			.prepare(
				`SELECT type || ' ' || name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY 1`
			)
			.pluck()
			.all();

	it('has the portal tables after the first start', () => {
		syncSchema(sqlite);

		expect(schemaObjects()).toEqual(
			expect.arrayContaining([
				'table stalker_portals',
				'table portal_scan_results',
				'table portal_scan_history'
			])
		);
	});

	it('is complete after the first start, without waiting for a restart', () => {
		syncSchema(sqlite);
		const firstStart = schemaObjects();

		syncSchema(sqlite);

		expect(firstStart).toEqual(schemaObjects());
	});
});
