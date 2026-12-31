/**
 * A guide sync must not keep requests and streams waiting. The clock is a
 * variable that the (spied) work moves, and other work is counted in turns of
 * the event loop, so nothing here depends on real time.
 */
import { XMLParser } from 'fast-xml-parser';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, destroyTestDb, type TestDatabase } from '../../../../test/db-helper';
import { livetvAccounts, livetvChannels } from '#lib/server/db/schema.js';
import type { LiveTvAccount } from '#lib/types/livetv.js';
import { M3uProvider } from './M3uProvider';
import { XstreamProvider } from './XstreamProvider';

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

const PROGRAMMES = 1000;
const GUIDE =
	'<tv><channel id="one.example"><display-name>One</display-name></channel>' +
	'<programme start="20260101000000 +0000" stop="20260101010000 +0000" channel="one.example"><title>News</title></programme>'.repeat(
		PROGRAMMES
	) +
	'</tv>';
const EPG_URL = 'http://guide.example.test/epg.xml';

function account(type: 'm3u' | 'xstream'): LiveTvAccount {
	const config =
		type === 'm3u'
			? {
					m3uConfig: {
						fileContent: '#EXTM3U\n#EXTINF:-1,One\nhttp://example.com/one.m3u8\n',
						epgUrl: EPG_URL
					}
				}
			: {
					xstreamConfig: {
						baseUrl: 'http://xstream.example.test',
						username: 'user',
						password: 'pass',
						epgUrl: EPG_URL
					}
				};
	return { id: type, name: type, providerType: type, enabled: true, ...config } as LiveTvAccount;
}

const providers = [
	['m3u', () => new M3uProvider()],
	['xstream', () => new XstreamProvider()]
] as const;

let turn = 0;
let counting = false;
let clock = 0;
const parsedInTurn: number[] = [];
const rowInTurn: number[] = [];

function countTurns() {
	turn++;
	if (counting) setImmediate(countTurns);
}

/** The most entries that fell into one turn of the event loop. */
function mostInOneTurn(turns: number[]) {
	return Math.max(...turns.map((t) => turns.filter((x) => x === t).length));
}

beforeAll(() => {
	for (const type of ['m3u', 'xstream'] as const) {
		testDb.db.insert(livetvAccounts).values({ id: type, name: type, providerType: type }).run();
		testDb.db
			.insert(livetvChannels)
			.values({
				id: `${type}-channel`,
				accountId: type,
				providerType: type,
				externalId: 'one.example',
				name: 'One'
			})
			.run();
	}
});

beforeEach(() => {
	parsedInTurn.length = 0;
	rowInTurn.length = 0;
	counting = true;
	setImmediate(countTurns);

	vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) =>
		String(input) === EPG_URL
			? new Response(GUIDE)
			: new Response(JSON.stringify({ user_info: { auth: 1 } }))
	);
	vi.spyOn(performance, 'now').mockImplementation(() => clock);
	const parse = XMLParser.prototype.parse;
	vi.spyOn(XMLParser.prototype, 'parse').mockImplementation(function (this: XMLParser, ...args) {
		clock += 4;
		parsedInTurn.push(turn);
		return parse.apply(this, args);
	});
});

afterEach(() => {
	counting = false;
	vi.restoreAllMocks();
});

afterAll(() => destroyTestDb(testDb));

describe.each(providers)('%s guide and the event loop', (type, create) => {
	it('gives other work turns while it parses the guide and builds the rows', async () => {
		// Each programme reads two times, and each reading costs 1 ms.
		const proto = Object.getPrototypeOf(create()) as { parseXmltvTime(value: string): Date };
		const parseTime = proto.parseXmltvTime;
		vi.spyOn(proto, 'parseXmltvTime').mockImplementation(function (this: unknown, value) {
			clock += 1;
			rowInTurn.push(turn);
			return parseTime.call(this, value);
		});

		const programs = await create().fetchEpg(
			account(type),
			new Date('2025-12-31T00:00:00Z'),
			new Date('2026-01-02T00:00:00Z')
		);

		expect(programs).toHaveLength(PROGRAMMES);
		expect(mostInOneTurn(parsedInTurn)).toBe(3);
		// Five programmes make the slice of 10 ms.
		expect(mostInOneTurn(rowInTurn)).toBe(10);
	});

	it('gives other work turns while the connection test reads the guide', async () => {
		const result = await create().testConnection(account(type));

		expect(result.profile?.epg?.status).toBe('reachable');
		expect(mostInOneTurn(parsedInTurn)).toBe(3);
		expect(new Set(parsedInTurn).size).toBeGreaterThan(1);
	});
});
