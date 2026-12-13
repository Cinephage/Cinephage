/** Tests XMLTV import and export, including localized text and DVR metadata. */

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, destroyTestDb } from '../../../../test/db-helper';
import { callHandlerRaw } from '../../../../test/api-helper';
import { epgPrograms, livetvAccounts, livetvChannels } from '#lib/server/db/schema.js';
import { syncSchema } from '#lib/server/db/schema-sync.js';
import { getEpgService } from '#lib/server/livetv/epg/EpgService.js';
import { channelLineupService } from '#lib/server/livetv/lineup/ChannelLineupService.js';
import { GET } from './+server';

const testDb = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	},
	initializeDatabase: vi.fn().mockResolvedValue(undefined)
}));

vi.mock('#lib/server/livetv/lineup/ChannelLineupService.js', () => ({
	channelLineupService: {
		getLineup: vi.fn(async () => [
			{
				id: 'lineup-item',
				channelId: 'lineup-channel',
				channelNumber: 123,
				position: 1,
				channel: { number: '9' },
				epgSourceChannelId: 'epg-source',
				epgId: 'lineup&tv',
				displayName: 'Lineup Channel'
			}
		])
	}
}));

const epgUrl = 'https://example.com/epg.xml';
const hourMs = 3_600_000;
const start = new Date(Date.now() + hourMs).setUTCMilliseconds(0);

function timestamp(slot: number) {
	return new Date(start + slot * hourMs).toISOString();
}

function xmltvTimestamp(slot: number) {
	return `${timestamp(slot).slice(0, 19).replace(/\D/g, '')} +0000`;
}

function programme(slot: number, contents: string) {
	return `<programme channel="source.tv" start="${xmltvTimestamp(slot)}" stop="${xmltvTimestamp(slot + 1)}">
		<title lang="en">Example Series</title>
		<title lang="fr">Exemple</title>
		${contents}
		<category lang="fr">Série</category>
	</programme>`;
}

function seedSource(providerType: 'm3u' | 'xstream') {
	testDb.db
		.insert(livetvAccounts)
		.values({
			id: 'source-account',
			name: 'EPG source',
			providerType,
			m3uConfig: providerType === 'm3u' ? { epgUrl } : null,
			xstreamConfig:
				providerType === 'xstream'
					? { baseUrl: 'https://example.com', username: 'user', password: 'password', epgUrl }
					: null
		})
		.run();
	testDb.db
		.insert(livetvChannels)
		.values({
			id: 'epg-source',
			accountId: 'source-account',
			providerType,
			externalId: 'source.tv',
			name: 'Source Channel'
		})
		.run();
}

async function getXml(lang = 'fr') {
	const { status, response } = await callHandlerRaw(GET, 'GET', undefined, {
		url: `http://localhost/api/livetv/epg.xml?lang=${lang}`
	});
	expect(status).toBe(200);
	return response.text();
}

beforeEach(() => {
	testDb.db.delete(epgPrograms).run();
	testDb.db.delete(livetvChannels).run();
	testDb.db.delete(livetvAccounts).run();
});

afterEach(() => vi.restoreAllMocks());
afterAll(() => destroyTestDb(testDb));

describe('GET /api/livetv/epg.xml', () => {
	it.each([
		[123, '9', 1, 123],
		[null, '17 HD', 2, 17],
		[null, null, 4, 4],
		[0, '99', 3, 0]
	] as const)(
		'exports assigned %s / provider %s / position %s as numeric alias %s after the name',
		async (channelNumber, providerNumber, position, expected) => {
			const [item] = await channelLineupService.getLineup();
			vi.mocked(channelLineupService.getLineup).mockResolvedValueOnce([
				{
					...item,
					channelNumber,
					position,
					channel: { ...item.channel, number: providerNumber },
					displayName: 'News & <HD>'
				}
			]);

			const xml = await getXml();
			expect(xml).toContain(
				`<channel id="lineup&amp;tv">\n    <display-name>News &amp; &lt;HD&gt;</display-name>\n    <display-name>${expected}</display-name>`
			);
			expect(xml.match(/<display-name>/g)).toHaveLength(2);
		}
	);

	it.each([
		[null, 'lineup-item'],
		['custom&guide', 'custom&amp;guide']
	] as const)(
		'keeps EPG ID %s and programme references unchanged when renumbering',
		async (epgId, xmlId) => {
			seedSource('m3u');
			vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
				new Response(`<tv>${programme(0, '')}</tv>`)
			);
			expect(await getEpgService().syncAccount('source-account')).toMatchObject({
				success: true,
				programsAdded: 1
			});
			const [item] = await channelLineupService.getLineup();
			vi.mocked(channelLineupService.getLineup).mockResolvedValueOnce([
				{ ...item, epgId, channelNumber: 7 }
			]);
			const before = await getXml();
			expect(before).toContain(`<channel id="${xmlId}">`);
			expect(before).toMatch(new RegExp(`<programme [^>]+channel="${xmlId}">`));
			expect(before).toContain('<display-name>7</display-name>');

			vi.mocked(channelLineupService.getLineup).mockResolvedValueOnce([
				{ ...item, epgId, channelNumber: 111 }
			]);
			expect(await getXml()).toBe(
				before.replace('<display-name>7</display-name>', '<display-name>111</display-name>')
			);
		}
	);

	it.each(['m3u', 'xstream'] as const)(
		'round-trips %s source episode metadata through sync, an upsert and a lineup override',
		async (providerType) => {
			seedSource(providerType);
			const fetchMock = vi.spyOn(globalThis, 'fetch');
			const sync = (xml: string) => {
				fetchMock.mockResolvedValueOnce(new Response(`<tv>${xml}</tv>`));
				return getEpgService().syncAccount('source-account');
			};
			const episodeOne = (title: string) => `
				<sub-title lang="en">Pilot</sub-title>
				<sub-title lang="fr">${title}</sub-title>
				<date>20251101</date>
				<episode-num system="dd_progid">EP12345678.0001</episode-num>
				<episode-num system="xmltv_ns">0 . 0 . 0/1</episode-num>
				<episode-num system="onscreen">001</episode-num>`;

			expect(await sync(programme(0, episodeOne('Ancien titre')))).toMatchObject({
				success: true,
				programsAdded: 1
			});
			expect(
				await sync(
					programme(
						0,
						`${episodeOne('Début &amp; fin')}<premiere lang="fr">Première</premiere><new />`
					) +
						programme(
							1,
							`<sub-title>007</sub-title>
							<episode-num system="xmltv_ns">0.1.</episode-num>
							<episode-num>002</episode-num><premiere />`
						) +
						programme(
							2,
							`${episodeOne('Début &amp; fin')}
							<previously-shown start="20251101" channel="original&amp;tv" />`
						)
				)
			).toMatchObject({ success: true, programsAdded: 2, programsUpdated: 1 });

			const xml = await getXml();
			expect(xml).toContain('<channel id="lineup&amp;tv">');
			const airings = xml.match(/<programme [\s\S]*?<\/programme>/g) ?? [];
			expect(airings).toHaveLength(3);
			for (const airing of airings) {
				expect(airing).toContain('channel="lineup&amp;tv"');
				expect(airing).toContain('<title lang="fr">Exemple</title>');
				expect(airing).toContain('<category lang="fr">Série</category>');
			}
			for (const airing of [airings[0], airings[2]]) {
				expect(airing).toContain('<sub-title lang="fr">Début &amp; fin</sub-title>');
				expect(airing).toContain('<date>20251101</date>');
				expect(airing).toContain('<episode-num system="dd_progid">EP12345678.0001</episode-num>');
				expect(airing).toContain('<episode-num system="xmltv_ns">0 . 0 . 0/1</episode-num>');
				expect(airing).toContain('<episode-num system="onscreen">001</episode-num>');
			}
			expect(airings[0]).toContain('<premiere lang="fr">Première</premiere>');
			expect(airings[0]).toContain('<new />');
			expect(airings[0]).not.toContain('<previously-shown');
			expect(airings[1]).toContain('<sub-title>007</sub-title>');
			expect(airings[1]).toContain('<episode-num system="xmltv_ns">0.1.</episode-num>');
			expect(airings[1]).toContain('<episode-num>002</episode-num>');
			expect(airings[1]).not.toContain('dd_progid');
			expect(airings[1]).toContain('<premiere></premiere>');
			expect(airings[1]).not.toContain('<date>');
			expect(airings[2]).toContain(
				'<previously-shown start="20251101" channel="original&amp;tv" />'
			);
			expect(airings[2]).not.toMatch(/<(?:new|premiere)\b/);
			expect(xml.match(/system="dd_progid"/g)).toHaveLength(2);

			const localAiring = testDb.sqlite
				.prepare('SELECT id FROM epg_programs WHERE start_time = ?')
				.get(timestamp(0)) as { id: string };
			expect(
				await sync(programme(0, '<sub-title /><date /><episode-num system="dd_progid" />'))
			).toMatchObject({ success: true, programsUpdated: 1 });
			const updatedAirings = (await getXml()).match(/<programme [\s\S]*?<\/programme>/g) ?? [];
			expect(updatedAirings).toHaveLength(3);
			expect(updatedAirings[0]).toContain(
				`<episode-num system="dd_progid">${localAiring.id}</episode-num>`
			);
			expect(updatedAirings[0]?.match(/<episode-num\b/g)).toHaveLength(1);
			expect(updatedAirings[0]).not.toMatch(/<(?:sub-title|date|previously-shown|premiere|new)\b/);
		}
	);

	it('prefers exact regional tags in XMLTV and keeps export metadata out of the guide UI', async () => {
		seedSource('m3u');
		vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
			new Response(
				`<tv>${programme(
					0,
					`<title lang="pt-BR">Série brasileira</title>
				<title lang="pt-PT">Série portuguesa</title>
				<sub-title lang="pt-BR">Episódio brasileiro</sub-title>
				<sub-title lang="pt-PT">Episódio português</sub-title>`
				)}</tv>`
			)
		);
		const service = getEpgService();
		expect(await service.syncAccount('source-account')).toMatchObject({
			success: true,
			programsAdded: 1
		});

		const xml = await getXml('pt-PT');
		expect(xml).toContain('<title lang="pt-pt">Série portuguesa</title>');
		expect(xml).toContain('<sub-title lang="pt-pt">Episódio português</sub-title>');
		expect(await getXml('pt')).toContain('<sub-title lang="pt-br">Episódio brasileiro</sub-title>');

		const programmeForUi = service
			.getGuideData(['epg-source'], new Date(), new Date(timestamp(1)), 'pt-PT')
			.get('epg-source')?.[0];
		expect(programmeForUi?.title).toBe('Série portuguesa');
		expect(programmeForUi).not.toHaveProperty('titleI18n');
		expect(programmeForUi).not.toHaveProperty('categoryI18n');
		expect(programmeForUi).not.toHaveProperty('dvrMetadata');
	});

	it('repairs migration 206 drift and exports the local ID for a legacy airing', async () => {
		seedSource('m3u');
		const migrationRecord = testDb.sqlite.prepare(
			'SELECT success FROM schema_migrations WHERE version = 206'
		);
		expect(migrationRecord.get()).toEqual({ success: 1 });
		testDb.sqlite.exec('ALTER TABLE epg_programs DROP COLUMN dvr_metadata');
		testDb.sqlite
			.prepare(
				`INSERT INTO epg_programs
				 (id, channel_id, external_channel_id, account_id, provider_type, title, category,
				  start_time, end_time, duration)
				 VALUES ('local-airing', 'epg-source', 'source.tv', 'source-account', 'm3u',
				         'Legacy programme', 'News', ?, ?, 3600)`
			)
			.run(timestamp(0), timestamp(1));
		syncSchema(testDb.sqlite);
		syncSchema(testDb.sqlite);
		expect(migrationRecord.get()).toEqual({ success: 1 });

		const xml = await getXml();
		expect(xml).toContain('<title>Legacy programme</title>');
		expect(xml).toContain('<category>News</category>');
		expect(xml).toContain('<episode-num system="dd_progid">local-airing</episode-num>');
		expect(xml.match(/<episode-num\b/g)).toHaveLength(1);
		expect(xml).not.toMatch(/<(?:sub-title|date|previously-shown|premiere|new)\b/);
	});
});
