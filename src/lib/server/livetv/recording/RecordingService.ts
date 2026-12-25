/**
 * Records Live TV programmes: what somebody picked in the guide, and every
 * airing of the titles that have a rule.
 *
 * A recording is a row that goes from `scheduled` to `recording` to `completed`
 * or `failed`. The rows are looked at every few seconds, so a restart loses
 * nothing: what was being recorded goes on in the same file.
 */

import { rm, rmdir, stat } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import { and, eq, gt, inArray, lt } from 'drizzle-orm';
import { NotFoundError, ValidationError } from '#lib/errors/index.js';
import { createChildLogger } from '#lib/logging/index.js';
import { db } from '#lib/server/db/index.js';
import {
	channelLineupItems,
	epgPrograms,
	livetvAccounts,
	livetvChannels,
	livetvRecordingRules,
	livetvRecordings
} from '#lib/server/db/schema.js';
import { liveTvEvents } from '#lib/server/livetv/LiveTvEvents.js';
import { getPlexStreamLimit } from '#lib/server/livetv/stream-limits.js';
import { publishTaskFailed } from '#lib/server/notifications/core/app-events.js';
import { getMediaBrowserNotifier } from '#lib/server/notifications/mediabrowser/index.js';
import type { BackgroundService, ServiceStatus } from '#lib/server/services/background-service.js';
import type {
	Recording,
	RecordingOverview,
	RecordingRule,
	recordingRequestSchema
} from '#lib/shared/recordings.js';
import type { z } from 'zod';
import { episodeOf, newRecordingPath } from './naming.js';
import { recordChannel, RecordingStopped } from './recorder.js';
import { getRecordingSettings } from './settings.js';

const logger = createChildLogger({ module: 'RecordingService', logDomain: 'livetv' });

const MINUTE = 60_000;
const TICK_MS = 10_000;
/** How far a programme may move in the guide and still be the one that was picked. */
const MAX_SHIFT_MS = 6 * 60 * MINUTE;
const CANCELLED_KEPT_MS = 24 * 60 * MINUTE;

type Row = typeof livetvRecordings.$inferSelect;
type Program = typeof epgPrograms.$inferSelect;

interface LineupChannel {
	id: string;
	name: string;
	guideChannelId: string;
	accountId: string;
	streamLimit: number;
}

interface Run {
	accountId: string;
	/** When the programme ends, without the minutes added after it. */
	programEnd: number;
	size: number;
	controller: AbortController;
	done: Promise<void>;
}

/** Why a run is ended from outside. */
const STOP = Symbol('stop');
const DISCARD = Symbol('discard');
const SHUTDOWN = Symbol('shutdown');

const sameTitle = (a: string, b: string) =>
	a.trim().toLocaleLowerCase() === b.trim().toLocaleLowerCase();

function lineupChannels(): Map<string, LineupChannel> {
	const rows = db
		.select({ item: channelLineupItems, channel: livetvChannels.name, account: livetvAccounts })
		.from(channelLineupItems)
		.innerJoin(livetvChannels, eq(channelLineupItems.channelId, livetvChannels.id))
		.innerJoin(livetvAccounts, eq(channelLineupItems.accountId, livetvAccounts.id))
		.all();
	const limits = new Map(
		rows.map(({ account }) => [account.id, account.playbackLimit ?? null] as const)
	);
	for (const [id, limit] of limits) limits.set(id, getPlexStreamLimit(id, limit));
	return new Map(
		rows.map(({ item, channel, account }) => [
			item.id,
			{
				id: item.id,
				name: item.customName ?? channel,
				guideChannelId: item.epgSourceChannelId ?? item.channelId,
				accountId: account.id,
				streamLimit: limits.get(account.id)!
			}
		])
	);
}

function getRow(id: string): Row | undefined {
	return db.select().from(livetvRecordings).where(eq(livetvRecordings.id, id)).get();
}

function update(id: string, values: Partial<Row>): void {
	db.update(livetvRecordings).set(values).where(eq(livetvRecordings.id, id)).run();
}

/** What is on this channel from now on. */
function comingPrograms(guideChannelId: string): Program[] {
	return db
		.select()
		.from(epgPrograms)
		.where(
			and(
				eq(epgPrograms.channelId, guideChannelId),
				gt(epgPrograms.endTime, new Date().toISOString())
			)
		)
		.orderBy(epgPrograms.startTime)
		.all();
}

function fromProgram(program: Program) {
	return {
		programId: program.id,
		title: program.title,
		episode: episodeOf(program.dvrMetadata),
		episodeTitle: program.dvrMetadata?.episodeTitles?.[0]?.text ?? null,
		description: program.description,
		startTime: program.startTime,
		endTime: program.endTime
	};
}

export class RecordingService implements BackgroundService {
	readonly name = 'RecordingService';
	private timer: NodeJS.Timeout | null = null;
	private readonly runs = new Map<string, Run>();
	private readonly onGuide = () => this.followGuide();

	get status(): ServiceStatus {
		return this.timer ? 'ready' : 'pending';
	}

	start(): void {
		if (this.timer) return;
		this.timer = setInterval(() => this.tick(), TICK_MS);
		liveTvEvents.onEpgSyncCompleted(this.onGuide);
		setImmediate(() => this.tick());
	}

	/** Leaves the rows as `recording`: the next start goes on with them. */
	async stop(): Promise<void> {
		if (this.timer) clearInterval(this.timer);
		this.timer = null;
		liveTvEvents.offEpgSyncCompleted(this.onGuide);
		for (const run of this.runs.values()) run.controller.abort(SHUTDOWN);
		await Promise.all([...this.runs.values()].map((run) => run.done));
	}

	overview(): RecordingOverview {
		const channels = lineupChannels();
		const rows = db
			.select()
			.from(livetvRecordings)
			.where(inArray(livetvRecordings.status, ['scheduled', 'recording', 'completed', 'failed']))
			.orderBy(livetvRecordings.startTime)
			.all();
		const pending = rows.filter(({ status }) => status === 'scheduled' || status === 'recording');
		const accountOf = (row: Row) => channels.get(row.lineupItemId ?? '')?.accountId;

		return {
			recordings: rows.map((row): Recording => {
				const channel = channels.get(row.lineupItemId ?? '');
				const together = pending.filter(
					(other) =>
						accountOf(other) === channel?.accountId &&
						other.startTime < row.endTime &&
						other.endTime > row.startTime
				);
				const { filePath, programId: _programId, createdAt: _createdAt, ...rest } = row;
				return {
					...rest,
					fileName: filePath && basename(filePath),
					size: this.runs.get(row.id)?.size ?? row.size,
					conflict:
						row.status === 'scheduled' && together.length > (channel?.streamLimit ?? Infinity)
				};
			}),
			rules: db
				.select()
				.from(livetvRecordingRules)
				.orderBy(livetvRecordingRules.title)
				.all()
				.map(({ id, lineupItemId, title }): RecordingRule => ({
					id,
					lineupItemId,
					title,
					channelName: channels.get(lineupItemId)?.name ?? ''
				})),
			settings: getRecordingSettings()
		};
	}

	schedule(request: z.output<typeof recordingRequestSchema>): void {
		if (!getRecordingSettings().folder) {
			throw new ValidationError('Choose a folder for the recordings first', { code: 'no_folder' });
		}
		const channel = lineupChannels().get(request.lineupItemId);
		if (!channel) throw new NotFoundError('Channel', request.lineupItemId);

		if ('programId' in request) {
			const program = db
				.select()
				.from(epgPrograms)
				.where(
					and(
						eq(epgPrograms.id, request.programId),
						eq(epgPrograms.channelId, channel.guideChannelId)
					)
				)
				.get();
			if (!program) throw new NotFoundError('Programme', request.programId);
			if (request.everyAiring) this.addRule(channel, program.title);
			this.add(channel, fromProgram(program));
		} else {
			this.add(channel, {
				title: request.title || channel.name,
				startTime: new Date(request.startTime).toISOString(),
				endTime: new Date(request.endTime).toISOString()
			});
		}
		this.tick();
	}

	private add(
		channel: LineupChannel,
		airing: Partial<Row> & Pick<Row, 'title' | 'startTime' | 'endTime'>
	) {
		if (Date.parse(airing.endTime) <= Date.now()) {
			throw new ValidationError('This programme is over');
		}
		const existing = db
			.select()
			.from(livetvRecordings)
			.where(
				and(
					eq(livetvRecordings.lineupItemId, channel.id),
					eq(livetvRecordings.startTime, airing.startTime)
				)
			)
			.get();
		if (existing?.status === 'completed') {
			throw new ValidationError('This programme was recorded already');
		}
		if (!existing) {
			db.insert(livetvRecordings)
				.values({ ...airing, lineupItemId: channel.id, channelName: channel.name })
				.run();
		} else if (existing.status === 'cancelled' || existing.status === 'failed') {
			update(existing.id, { ...airing, status: 'scheduled', error: null, filePath: null, cuts: 0 });
		}
	}

	private addRule(channel: LineupChannel, title: string): void {
		const rules = db
			.select()
			.from(livetvRecordingRules)
			.where(eq(livetvRecordingRules.lineupItemId, channel.id))
			.all();
		if (!rules.some((rule) => sameTitle(rule.title, title))) {
			db.insert(livetvRecordingRules).values({ lineupItemId: channel.id, title }).run();
		}
		this.applyRules();
	}

	/** Forgets the rule and what it still had to record. What it recorded stays. */
	removeRule(id: string): void {
		db.delete(livetvRecordings)
			.where(
				and(
					eq(livetvRecordings.ruleId, id),
					inArray(livetvRecordings.status, ['scheduled', 'cancelled'])
				)
			)
			.run();
		const { changes } = db
			.delete(livetvRecordingRules)
			.where(eq(livetvRecordingRules.id, id))
			.run();
		if (!changes) throw new NotFoundError('Recording rule', id);
	}

	/** Ends a recording now, and keeps what it has. */
	async stopRecording(id: string): Promise<void> {
		const run = this.runs.get(id);
		if (!run) throw new ValidationError('This is not being recorded');
		run.controller.abort(STOP);
		await run.done;
	}

	/** Cancels a recording, or deletes it with its file. */
	async remove(id: string): Promise<void> {
		const run = this.runs.get(id);
		run?.controller.abort(DISCARD);
		await run?.done;
		const row = getRow(id);
		if (!row) throw new NotFoundError('Recording', id);

		if (row.filePath) {
			await rm(row.filePath, { force: true });
			// The folder of the title goes with its last recording.
			await rmdir(dirname(row.filePath)).catch(() => {});
			getMediaBrowserNotifier().queueUpdate(row.filePath, 'Deleted', 'delete');
		}
		if (row.ruleId && Date.parse(row.endTime) > Date.now()) {
			// Remembered, or the rule would schedule it again.
			update(id, { status: 'cancelled', filePath: null, size: 0 });
		} else {
			db.delete(livetvRecordings).where(eq(livetvRecordings.id, id)).run();
		}
	}

	filePath(id: string): string {
		const path = getRow(id)?.filePath;
		if (!path) throw new NotFoundError('Recording', id);
		return path;
	}

	/** Starts what is due, and closes what could not be recorded in time. */
	tick(): void {
		const { startEarly, endLate } = getRecordingSettings();
		const due = db
			.select()
			.from(livetvRecordings)
			.where(
				and(
					inArray(livetvRecordings.status, ['scheduled', 'recording']),
					lt(livetvRecordings.startTime, new Date(Date.now() + startEarly * MINUTE).toISOString())
				)
			)
			.orderBy(livetvRecordings.startTime)
			.all()
			.filter((row) => !this.runs.has(row.id));
		if (due.length === 0) return;

		const channels = lineupChannels();
		for (const row of due) {
			const channel = channels.get(row.lineupItemId ?? '');
			if (Date.parse(row.endTime) + endLate * MINUTE <= Date.now()) {
				void this.finish(row.id, row.error ?? 'missed');
			} else if (!channel) {
				void this.finish(row.id, 'no_channel');
			} else if (this.takeStream(channel)) {
				this.begin(row, channel);
			} else if (row.error !== 'busy') {
				update(row.id, { error: 'busy' });
			}
		}
	}

	/** False when every stream of the account records something already. */
	private takeStream({ accountId, streamLimit }: LineupChannel): boolean {
		const running = [...this.runs.values()].filter((run) => run.accountId === accountId);
		if (running.length < streamLimit) return true;
		// One that only records the minutes after its programme makes room.
		running
			.find((run) => run.programEnd <= Date.now() && !run.controller.signal.aborted)
			?.controller.abort(STOP);
		return false;
	}

	private begin(row: Row, channel: LineupChannel): void {
		const run: Run = {
			accountId: channel.accountId,
			programEnd: Date.parse(row.endTime),
			size: row.size,
			controller: new AbortController(),
			done: Promise.resolve()
		};
		this.runs.set(row.id, run);
		run.done = this.record(row, channel, run).finally(() => {
			this.runs.delete(row.id);
			// Another one may be waiting for the stream.
			if (this.timer) this.tick();
		});
	}

	private async record(row: Row, channel: LineupChannel, run: Run): Promise<void> {
		const { folder, endLate } = getRecordingSettings();
		const { signal } = run.controller;
		let cuts = row.cuts;
		let error: string | null;
		try {
			// A folder that is gone is a disk that is not mounted: never create it.
			if (!folder || (await stat(folder).catch(() => null)) === null) {
				throw new RecordingStopped('no_folder');
			}
			const path = row.filePath ?? (await newRecordingPath(folder, row));
			if (row.status === 'recording') cuts++;
			update(row.id, { status: 'recording', filePath: path, cuts, error: null });
			logger.info({ recordingId: row.id, title: row.title, channel: channel.name }, 'Recording');

			const result = await recordChannel({
				lineupItemId: channel.id,
				path,
				endsAt: () => run.programEnd + endLate * MINUTE,
				signal,
				onProgress: (size) => (run.size = size)
			});
			cuts += result.cuts;
			error = result.error ?? 'no_data';
		} catch (cause) {
			logger.error({ err: cause, recordingId: row.id }, 'The recording had to stop');
			error = cause instanceof Error ? cause.message : String(cause);
		} finally {
			update(row.id, { cuts });
		}
		if (signal.reason === SHUTDOWN || signal.reason === DISCARD) return;
		await this.finish(row.id, error);
	}

	/** Closes a recording by what its file holds; `error` says why there is nothing, or not all. */
	private async finish(id: string, error: string): Promise<void> {
		const row = getRow(id);
		if (!row) return;
		const size = row.filePath
			? await stat(row.filePath).then(
					(file) => file.size,
					() => 0
				)
			: 0;

		if (size > 0) {
			const partial = ['disk_full', 'no_folder', 'missed'].includes(error);
			update(id, { status: 'completed', size, error: partial ? error : null });
			getMediaBrowserNotifier().queueUpdate(row.filePath!, 'Created', 'import');
			logger.info({ recordingId: id, title: row.title, size, cuts: row.cuts }, 'Recorded');
			return;
		}
		if (row.filePath) {
			await rm(row.filePath, { force: true }).catch(() => {});
			await rmdir(dirname(row.filePath)).catch(() => {});
		}
		update(id, { status: 'failed', filePath: null, size: 0, error });
		logger.warn({ recordingId: id, title: row.title, error }, 'Nothing was recorded');
		publishTaskFailed({
			taskId: `livetv-recording-${id}`,
			taskName: `Recording of ${row.title}`,
			error
		});
	}

	/** After each guide update: programmes move, end later, and new airings appear. */
	followGuide(): void {
		const channels = lineupChannels();
		const rows = db
			.select()
			.from(livetvRecordings)
			.where(inArray(livetvRecordings.status, ['scheduled', 'recording']))
			.all();
		for (const row of rows) {
			const channel = channels.get(row.lineupItemId ?? '');
			if (!channel || !row.programId) continue;
			const programs = comingPrograms(channel.guideChannelId).filter(({ title }) =>
				sameTitle(title, row.title)
			);
			let program = programs.find(({ id }) => id === row.programId);
			if (!program && row.status === 'scheduled') {
				program = this.nearest(row, programs, rows);
				// A rule finds the next airing by itself. What somebody picked keeps its time.
				if (!program && row.ruleId && programs.length > 0) {
					db.delete(livetvRecordings).where(eq(livetvRecordings.id, row.id)).run();
				}
			}
			if (!program) continue;
			update(row.id, fromProgram(program));
			const run = this.runs.get(row.id);
			if (run) run.programEnd = Date.parse(program.endTime);
		}
		this.applyRules();
		db.delete(livetvRecordings)
			.where(
				and(
					eq(livetvRecordings.status, 'cancelled'),
					lt(livetvRecordings.endTime, new Date(Date.now() - CANCELLED_KEPT_MS).toISOString())
				)
			)
			.run();
	}

	/** Where a programme went that is no longer at its time. */
	private nearest(row: Row, programs: Program[], rows: Row[]): Program | undefined {
		const shift = (program: Program) =>
			Math.abs(Date.parse(program.startTime) - Date.parse(row.startTime));
		return programs
			.filter(
				(program) =>
					shift(program) <= MAX_SHIFT_MS &&
					!rows.some(
						(other) =>
							other.lineupItemId === row.lineupItemId && other.startTime === program.startTime
					)
			)
			.sort((a, b) => shift(a) - shift(b))[0];
	}

	private applyRules(): void {
		const rules = db.select().from(livetvRecordingRules).all();
		if (rules.length === 0) return;
		const channels = lineupChannels();
		for (const rule of rules) {
			const channel = channels.get(rule.lineupItemId);
			if (!channel) continue;
			const known = db
				.select()
				.from(livetvRecordings)
				.where(eq(livetvRecordings.lineupItemId, rule.lineupItemId))
				.all();
			for (const program of comingPrograms(channel.guideChannelId)) {
				if (!sameTitle(program.title, rule.title)) continue;
				const airing = fromProgram(program);
				const again = known.some(
					(row) =>
						row.startTime === airing.startTime ||
						// The same episode, shown again.
						(airing.episode !== null &&
							row.episode === airing.episode &&
							row.status !== 'failed' &&
							row.status !== 'cancelled' &&
							sameTitle(row.title, airing.title))
				);
				if (again) continue;
				known.push(
					db
						.insert(livetvRecordings)
						.values({
							...airing,
							ruleId: rule.id,
							lineupItemId: channel.id,
							channelName: channel.name
						})
						.returning()
						.get()
				);
			}
		}
	}
}

let instance: RecordingService | null = null;

export function getRecordingService(): RecordingService {
	return (instance ??= new RecordingService());
}
