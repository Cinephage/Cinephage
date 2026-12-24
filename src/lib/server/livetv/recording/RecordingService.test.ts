import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { eq } from 'drizzle-orm';
import { createTestDb, destroyTestDb, type TestDatabase } from '../../../../test/db-helper';
import {
	channelLineupItems,
	epgPrograms,
	livetvAccounts,
	livetvChannels,
	livetvRecordingRules,
	livetvRecordings
} from '#lib/server/db/schema.js';
import type { EpgDvrMetadata } from '#lib/types/livetv.js';

const testDb: TestDatabase = createTestDb();
const openTsStream = vi.hoisted(() => vi.fn());
const publishTaskFailed = vi.hoisted(() => vi.fn());
const queueUpdate = vi.hoisted(() => vi.fn());

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	}
}));
vi.mock('#lib/server/livetv/streaming/StreamRequestHandler.js', () => ({ openTsStream }));
vi.mock('#lib/server/notifications/core/app-events.js', () => ({ publishTaskFailed }));
vi.mock('#lib/server/notifications/mediabrowser/index.js', () => ({
	getMediaBrowserNotifier: () => ({ queueUpdate })
}));

const { RecordingService } = await import('./RecordingService.js');
const { ProviderBusyError } = await import('#lib/server/livetv/streaming/provider-busy.js');
const { setRecordingSettings } = await import('./settings.js');

const HOUR = 3_600_000;
const at = (ms: number) => new Date(Date.now() + ms).toISOString();

let folder: string;
let service: InstanceType<typeof RecordingService>;

/** A channel that sends a chunk every few milliseconds, until it is left. */
function live(text = 'x') {
	return async (_id: string, signal: AbortSignal) => {
		let timer: NodeJS.Timeout;
		return new ReadableStream<Uint8Array>({
			start(controller) {
				timer = setInterval(() => controller.enqueue(new TextEncoder().encode(text)), 10);
				signal.addEventListener('abort', () => {
					clearInterval(timer);
					controller.error(signal.reason);
				});
			},
			cancel: () => clearInterval(timer)
		});
	};
}

function program(id: string, title: string, start: number, end: number, extra = {}) {
	testDb.db
		.insert(epgPrograms)
		.values({
			id,
			title,
			channelId: 'channel',
			externalChannelId: 'x1',
			accountId: 'account',
			providerType: 'm3u',
			startTime: at(start),
			endTime: at(end),
			duration: (end - start) / 1000,
			...extra
		})
		.run();
}

const episode = (value: string): { dvrMetadata: EpgDvrMetadata } => ({
	dvrMetadata: { episodeNumbers: [{ system: 'xmltv_ns', value }] }
});
const rows = () =>
	testDb.db.select().from(livetvRecordings).orderBy(livetvRecordings.startTime).all();
const files = () => readdirSync(folder, { recursive: true }).map(String).sort();
const settled = (status: string, index = 0) =>
	vi.waitFor(() => expect(rows()[index].status).toBe(status), { timeout: 5000, interval: 20 });

beforeEach(() => {
	folder = mkdtempSync(join(tmpdir(), 'cinephage-recordings-'));
	testDb.db
		.insert(livetvAccounts)
		.values({ id: 'account', name: 'TV', providerType: 'm3u', playbackLimit: 1 })
		.run();
	testDb.db
		.insert(livetvChannels)
		.values({
			id: 'channel',
			accountId: 'account',
			providerType: 'm3u',
			externalId: 'x1',
			name: 'One'
		})
		.run();
	testDb.db
		.insert(channelLineupItems)
		.values({
			id: 'item',
			accountId: 'account',
			channelId: 'channel',
			position: 1,
			channelNumber: 1
		})
		.run();
	setRecordingSettings({ folder, startEarly: 0, endLate: 0 });
	openTsStream.mockReset().mockImplementation(live());
	publishTaskFailed.mockReset();
	queueUpdate.mockReset();
	service = new RecordingService();
});

afterEach(async () => {
	await service.stop();
	testDb.db.delete(livetvRecordings).run();
	testDb.db.delete(livetvRecordingRules).run();
	testDb.db.delete(livetvAccounts).run();
	rmSync(folder, { recursive: true, force: true });
});
afterAll(() => destroyTestDb(testDb));

describe('recording a programme', () => {
	it('records what is on until its end, in a file named after it', async () => {
		program('p1', 'News: Late', -1000, 400, episode('0.4.'));
		service.schedule({ lineupItemId: 'item', programId: 'p1', everyAiring: false });
		await settled('completed');

		const [row] = rows();
		expect(files()).toEqual(['News Late', join('News Late', 'News Late - S01E05.ts')]);
		expect(readFileSync(row.filePath!, 'utf8')).toMatch(/^x{5,}$/);
		expect(row).toMatchObject({ size: readFileSync(row.filePath!).length, cuts: 0, error: null });
		expect(queueUpdate).toHaveBeenCalledWith(row.filePath, 'Created', 'import');
		expect(service.overview().recordings[0].fileName).toBe(basename(row.filePath!));
	});

	it('waits for the start, and needs a folder', () => {
		program('p1', 'Film', HOUR, 2 * HOUR);
		service.schedule({ lineupItemId: 'item', programId: 'p1', everyAiring: false });
		expect(rows()[0].status).toBe('scheduled');
		expect(openTsStream).not.toHaveBeenCalled();

		setRecordingSettings({ folder: '', startEarly: 0, endLate: 0 });
		expect(() =>
			service.schedule({ lineupItemId: 'item', programId: 'p1', everyAiring: false })
		).toThrow('folder');
	});

	it('comes back to a busy provider when it said to', async () => {
		const timers = vi.spyOn(globalThis, 'setTimeout');
		openTsStream.mockRejectedValue(new ProviderBusyError('m3u', 600_000));
		program('p1', 'Film', -1000, HOUR);
		service.schedule({ lineupItemId: 'item', programId: 'p1', everyAiring: false });
		await vi.waitFor(() => expect(timers.mock.calls.map(([, ms]) => ms)).toContain(600_000));
		expect(openTsStream).toHaveBeenCalledOnce();
		timers.mockRestore();
	});

	it('says so when nothing came, and leaves no empty file', async () => {
		openTsStream.mockRejectedValue(new Error('Upstream error: 403'));
		program('p1', 'Film', -1000, 200);
		service.schedule({ lineupItemId: 'item', programId: 'p1', everyAiring: false });
		await settled('failed');
		expect(rows()[0].error).toBe('Upstream error: 403');
		expect(files()).toEqual([]);
		expect(publishTaskFailed).toHaveBeenCalledOnce();
	});

	it('does not create a folder that is gone', async () => {
		rmSync(folder, { recursive: true });
		program('p1', 'Film', -1000, HOUR);
		service.schedule({ lineupItemId: 'item', programId: 'p1', everyAiring: false });
		await settled('failed');
		expect(rows()[0].error).toBe('no_folder');
		expect(existsSync(folder)).toBe(false);
	});

	it('goes on in the same file after a restart', async () => {
		program('p1', 'Film', -1000, HOUR);
		service.schedule({ lineupItemId: 'item', programId: 'p1', everyAiring: false });
		await vi.waitFor(() => expect(service.overview().recordings[0].size).toBeGreaterThan(3));
		await service.stop();
		expect(rows()[0].status).toBe('recording');

		openTsStream.mockImplementation(live('y'));
		service = new RecordingService();
		service.tick();
		await vi.waitFor(() => expect(readFileSync(rows()[0].filePath!, 'utf8')).toMatch(/^x+y{3,}$/));
		await service.stopRecording(rows()[0].id);
		expect(rows()[0]).toMatchObject({ status: 'completed', cuts: 1 });
	});

	it('reports what it missed while it was off', async () => {
		program('p1', 'Film', HOUR, 2 * HOUR);
		service.schedule({ lineupItemId: 'item', programId: 'p1', everyAiring: false });
		testDb.db
			.update(livetvRecordings)
			.set({ startTime: at(-2 * HOUR), endTime: at(-HOUR) })
			.run();
		service.tick();
		expect(rows()[0]).toMatchObject({ status: 'failed', error: 'missed' });
	});

	it('records no more at once than the account allows, and flags it', async () => {
		program('p1', 'First', -1000, HOUR);
		program('p2', 'Second', -500, HOUR);
		service.schedule({ lineupItemId: 'item', programId: 'p1', everyAiring: false });
		service.schedule({ lineupItemId: 'item', programId: 'p2', everyAiring: false });
		await settled('recording');
		expect(rows()[1]).toMatchObject({ status: 'scheduled', error: 'busy' });
		expect(service.overview().recordings[1].conflict).toBe(true);

		await service.stopRecording(rows()[0].id);
		service.tick();
		await settled('recording', 1);
	});

	it('cuts the minutes after a programme to make room for the next one', async () => {
		setRecordingSettings({ folder, startEarly: 0, endLate: 30 });
		program('p1', 'First', -HOUR, -1000);
		program('p2', 'Second', -1000, HOUR);
		testDb.db
			.insert(livetvRecordings)
			.values({
				title: 'First',
				channelName: 'One',
				lineupItemId: 'item',
				startTime: at(-HOUR),
				endTime: at(-1000)
			})
			.run();
		service.tick();
		await vi.waitFor(() => expect(service.overview().recordings[0].size).toBeGreaterThan(0));
		service.schedule({ lineupItemId: 'item', programId: 'p2', everyAiring: false });
		await settled('completed');
		service.tick();
		await settled('recording', 1);
	});

	it('deletes the file with the recording, and the folder with the last one', async () => {
		program('p1', 'Film', -1000, 200);
		service.schedule({ lineupItemId: 'item', programId: 'p1', everyAiring: false });
		await settled('completed');
		await service.remove(rows()[0].id);
		expect(files()).toEqual([]);
		expect(existsSync(folder)).toBe(true);
		expect(rows()).toEqual([]);
	});
});

describe('every airing', () => {
	const scheduleAll = (programId: string) =>
		service.schedule({ lineupItemId: 'item', programId, everyAiring: true });

	it('records each airing once, and not the same episode twice', () => {
		program('p1', 'Show', HOUR, 2 * HOUR, episode('1.0.'));
		program('p2', 'Other', 2 * HOUR, 3 * HOUR);
		program('p3', 'SHOW', 3 * HOUR, 4 * HOUR, episode('1.0.'));
		program('p4', 'Show', 5 * HOUR, 6 * HOUR, episode('1.1.'));
		scheduleAll('p1');
		scheduleAll('p1');
		expect(rows().map(({ programId }) => programId)).toEqual(['p1', 'p4']);
		expect(service.overview().rules).toEqual([
			expect.objectContaining({ title: 'Show', channelName: 'One' })
		]);

		program('p5', 'Show', 25 * HOUR, 26 * HOUR, episode('1.2.'));
		service.followGuide();
		expect(rows().map(({ programId }) => programId)).toEqual(['p1', 'p4', 'p5']);
	});

	it('leaves out the airing somebody cancelled', async () => {
		program('p1', 'Show', HOUR, 2 * HOUR);
		program('p2', 'Show', 3 * HOUR, 4 * HOUR);
		scheduleAll('p1');
		await service.remove(rows()[0].id);
		service.followGuide();
		expect(service.overview().recordings.map(({ startTime }) => startTime)).toEqual([
			rows()[1].startTime
		]);
	});

	it('keeps what it recorded when the rule goes', async () => {
		program('p1', 'Show', -1000, 200);
		program('p2', 'Show', 3 * HOUR, 4 * HOUR);
		scheduleAll('p1');
		await settled('completed');
		service.removeRule(service.overview().rules[0].id);
		expect(rows()).toEqual([expect.objectContaining({ status: 'completed', ruleId: null })]);
	});
});

describe('when the guide changes', () => {
	const change = (id: string, values: object) =>
		testDb.db.update(epgPrograms).set(values).where(eq(epgPrograms.id, id)).run();

	it('follows a programme that ends later or moves', () => {
		program('p1', 'Match', HOUR, 2 * HOUR);
		service.schedule({ lineupItemId: 'item', programId: 'p1', everyAiring: false });
		const later = at(3 * HOUR);
		change('p1', { endTime: later });
		service.followGuide();
		expect(rows()[0].endTime).toBe(later);

		testDb.db.delete(epgPrograms).run();
		program('p2', 'Match', 2 * HOUR, 4 * HOUR);
		service.followGuide();
		expect(rows()).toEqual([expect.objectContaining({ programId: 'p2', status: 'scheduled' })]);
	});

	it('keeps the time somebody picked when the title is gone', () => {
		program('p1', 'Match', HOUR, 2 * HOUR);
		service.schedule({ lineupItemId: 'item', programId: 'p1', everyAiring: false });
		const [{ startTime }] = rows();
		change('p1', { title: 'Something else' });
		service.followGuide();
		expect(rows()[0]).toMatchObject({ startTime, title: 'Match' });
	});
});
