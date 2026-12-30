/**
 * In-memory playback contexts.
 *
 * One playback object is the unit for solo playback, remote control, handoff and
 * watch parties. The server owns the timeline, queue and membership; renderers
 * report facts, controllers send intents, and the server writes watch progress
 * for every member that is watching.
 */

import { randomUUID } from 'node:crypto';
import { createChildLogger } from '#lib/logging/index.js';
import { hub as defaultHub, type RealtimeHub } from '#lib/server/realtime/hub.js';
import {
	CATCH_UP_TOLERANCE_SEC,
	clampPosition,
	computeMargin,
	DEFAULT_PING_MS,
	DEFAULT_WAIT_TIMEOUT_MS,
	MAX_PING_MS,
	ORPHAN_CONNECTION_EPSILON_MS,
	ORPHAN_TIMEOUT_MS,
	positionAt,
	PROGRESS_TICK_MS,
	WAIT_TOLERANCE_SEC,
	WHEN_TOLERANCE_MS
} from './timeline.js';
import type {
	CreatePlaybackParams,
	IntentContext,
	MediaKind,
	PlaybackContextOptions,
	PlaybackIntent,
	PlaybackMedia,
	PlaybackSnapshot,
	PlaybackState,
	ProgressWriteInput,
	ProgressWriter,
	QueueEntry,
	QueueInput,
	RendererReportContext,
	RendererReportInput,
	RepeatMode,
	SnapshotRenderer,
	WaitingReason
} from './types.js';

const logger = createChildLogger({ module: 'PlaybackContext', logDomain: 'streams' });

export class PlaybackContextError extends Error {
	readonly status: number;
	readonly code: string;

	constructor(status: number, code: string, message: string) {
		super(message);
		this.name = 'PlaybackContextError';
		this.status = status;
		this.code = code;
	}
}

interface InternalMember {
	userId: string;
	name: string;
	role: 'owner' | 'member';
	joinedAt: number;
}

interface InternalInvite {
	userId: string;
	name: string;
	invitedAt: number;
}

interface InternalRenderer {
	deviceId: string;
	name: string;
	userId: string;
	ready: boolean;
	buffering: boolean;
	ignoreWait: boolean;
	pingMs: number;
	failed?: boolean;
}

interface InternalPlayback {
	id: string;
	revision: number;
	ownerUserId: string;
	createdAt: number;
	updatedAt: string;
	lastActivityAt: number;
	waitingSince: number | null;
	lastProgressAt: number;
	state: PlaybackState;
	waitingReason: WaitingReason | null;
	positionSec: number;
	anchorAt: number;
	resumePlaying: boolean;
	media: PlaybackMedia;
	queue: QueueEntry[];
	index: number;
	repeat: RepeatMode;
	members: InternalMember[];
	invites: InternalInvite[];
	renderers: InternalRenderer[];
	joinable: boolean;
	name?: string;
}

const defaultProgressWriter: ProgressWriter = async (userId, input) => {
	const { savePlaybackProgress } = await import('#lib/server/playback/progress.js');
	await savePlaybackProgress(userId, input);
};

function invalid(message: string): PlaybackContextError {
	return new PlaybackContextError(400, 'VALIDATION_ERROR', message);
}

function forbidden(message = 'Forbidden'): PlaybackContextError {
	return new PlaybackContextError(403, 'FORBIDDEN', message);
}

function notFound(message = 'Playback not found'): PlaybackContextError {
	return new PlaybackContextError(404, 'NOT_FOUND', message);
}

export class PlaybackContextService {
	private readonly playbacks = new Map<string, InternalPlayback>();
	private readonly now: () => number;
	private readonly waitTimeoutMs: number;
	private readonly marginOption: number | ((maxPingMs: number) => number) | undefined;
	private readonly defaultPingMs: number;
	private readonly maxPingMs: number;
	private readonly progressWriter: ProgressWriter;
	private readonly hub: RealtimeHub;
	private sweeper: ReturnType<typeof setInterval> | null = null;

	constructor(options: PlaybackContextOptions = {}) {
		this.now = options.now ?? (() => Date.now());
		this.waitTimeoutMs = options.waitTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
		this.marginOption = options.marginMs;
		this.defaultPingMs = options.defaultPingMs ?? DEFAULT_PING_MS;
		this.maxPingMs = options.maxPingMs ?? MAX_PING_MS;
		this.progressWriter = options.progressWriter ?? defaultProgressWriter;
		this.hub = options.hub ?? defaultHub;

		const sweepInterval = options.sweepIntervalMs ?? 5000;
		if (sweepInterval > 0) {
			this.sweeper = setInterval(() => {
				try {
					this.sweep();
				} catch (error) {
					logger.warn({ err: error }, '[PlaybackContext] Sweep failed');
				}
			}, sweepInterval);
			this.sweeper.unref?.();
		}
	}

	dispose(): void {
		if (this.sweeper) {
			clearInterval(this.sweeper);
			this.sweeper = null;
		}
	}

	// -------------------------------------------------------------------------
	// Creation, listing and visibility
	// -------------------------------------------------------------------------

	createPlayback(params: CreatePlaybackParams): PlaybackSnapshot {
		this.assertMediaInput(params.media, 'media');
		if (!params.userId || !params.deviceId) throw invalid('Missing playback actor');

		const now = this.now();
		let queue: QueueEntry[];
		let index = params.index ?? 0;

		if (params.queue === undefined) {
			const entry: QueueEntry = {
				entryId: randomUUID(),
				kind: params.media.kind,
				fileId: params.media.fileId
			};
			if (params.media.title !== undefined) entry.title = params.media.title;
			if (params.media.subtitle !== undefined) entry.subtitle = params.media.subtitle;
			if (params.media.durationSec !== undefined) entry.durationSec = params.media.durationSec;
			queue = [entry];
			index = 0;
		} else {
			if (!Array.isArray(params.queue) || params.queue.length === 0) {
				throw invalid('Queue must contain at least one entry');
			}
			for (const entry of params.queue) this.assertMediaInput(entry, 'queue entry');
			queue = params.queue.map((entry) => this.buildQueueEntry(entry));
		}

		if (!Number.isInteger(index) || index < 0 || index >= queue.length) {
			throw invalid('Queue index is out of range');
		}
		if (
			params.queue !== undefined &&
			(queue[index]!.kind !== params.media.kind || queue[index]!.fileId !== params.media.fileId)
		) {
			throw invalid('Queue entry at index must match media');
		}
		if (params.startAtSec !== undefined && !Number.isFinite(params.startAtSec)) {
			throw invalid('Invalid start position');
		}

		const media: PlaybackMedia = {
			kind: params.media.kind,
			fileId: params.media.fileId,
			title: params.media.title ?? queue[index]!.title ?? ''
		};
		if (params.media.subtitle !== undefined) media.subtitle = params.media.subtitle;
		else if (queue[index]!.subtitle !== undefined && params.queue !== undefined) {
			media.subtitle = queue[index]!.subtitle;
		}
		if (params.media.durationSec !== undefined) media.durationSec = params.media.durationSec;
		else if (queue[index]!.durationSec !== undefined && params.queue !== undefined) {
			media.durationSec = queue[index]!.durationSec;
		}

		const targetDeviceId = params.targetDeviceId ?? params.deviceId;
		const targetDeviceName = params.targetDeviceName ?? params.deviceName;
		this.detachDeviceFromOtherPlaybacks(targetDeviceId, null, now);
		const nowIso = new Date(now).toISOString();
		const playback: InternalPlayback = {
			id: randomUUID(),
			revision: 1,
			ownerUserId: params.userId,
			createdAt: now,
			updatedAt: nowIso,
			lastActivityAt: now,
			waitingSince: now,
			lastProgressAt: now,
			state: 'waiting',
			waitingReason: 'load',
			positionSec: clampPosition(params.startAtSec ?? 0),
			anchorAt: now,
			resumePlaying: params.autoplay !== false,
			media,
			queue,
			index,
			repeat: 'off',
			members: [{ userId: params.userId, name: params.userName, role: 'owner', joinedAt: now }],
			invites: [],
			renderers: [
				{
					deviceId: targetDeviceId,
					name: targetDeviceName,
					userId: params.userId,
					ready: false,
					buffering: false,
					ignoreWait: false,
					pingMs: this.defaultPingMs
				}
			],
			joinable: false
		};
		this.playbacks.set(playback.id, playback);
		return this.emitPlayback(playback, now);
	}

	listPlaybacks(userId: string): PlaybackSnapshot[] {
		const now = this.now();
		return [...this.playbacks.values()]
			.filter((playback) => {
				if (!this.canView(playback, userId)) return false;
				return !this.isOrphanStale(playback, now);
			})
			.sort((a, b) => b.createdAt - a.createdAt)
			.map((playback) => this.snapshot(playback, now));
	}

	getPlayback(userId: string, id: string): PlaybackSnapshot {
		const playback = this.requirePlayback(id);
		if (!this.canView(playback, userId)) {
			throw forbidden('Not a member of this playback');
		}
		return this.snapshot(playback, this.now());
	}

	// -------------------------------------------------------------------------
	// Intents
	// -------------------------------------------------------------------------

	intent(id: string, intent: PlaybackIntent, ctx: IntentContext): PlaybackSnapshot | null {
		const playback = this.requirePlayback(id);
		const now = this.now();

		if (intent.intent === 'join') {
			if (this.isMember(playback, ctx.userId)) return this.snapshot(playback, now);
			if (!playback.joinable) throw forbidden('Playback is not joinable');
			if (!this.isInvited(playback, ctx.userId)) {
				throw forbidden('Not invited to this playback');
			}
			playback.members.push({
				userId: ctx.userId,
				name: ctx.userName ?? ctx.userId,
				role: 'member',
				joinedAt: now
			});
			this.bump(playback, now);
			return this.emitPlayback(playback, now);
		}

		if (!this.isMember(playback, ctx.userId)) throw forbidden('Not a member of this playback');

		switch (intent.intent) {
			case 'leave':
				return this.handleLeave(playback, ctx.userId, now);
			case 'pause':
				return this.handlePause(playback, now);
			case 'unpause':
				return this.handleUnpause(playback, now);
			case 'seek': {
				if (!Number.isFinite(intent.positionSec)) throw invalid('Invalid seek position');
				return this.handleSeek(playback, clampPosition(intent.positionSec), now);
			}
			case 'stop':
				return this.endPlayback(playback, 'stopped', { now });
			case 'setRepeat': {
				if (intent.mode !== 'off' && intent.mode !== 'all' && intent.mode !== 'one') {
					throw invalid('Invalid repeat mode');
				}
				if (playback.repeat === intent.mode) return this.snapshot(playback, now);
				playback.repeat = intent.mode;
				return this.changeAndEmit(playback, now);
			}
			case 'next': {
				if (!this.advanceNext(playback, now)) return null;
				return this.emitPlayback(playback, now);
			}
			case 'previous': {
				this.advancePrevious(playback, now);
				return this.emitPlayback(playback, now);
			}
			case 'setItem': {
				const index = playback.queue.findIndex((entry) => entry.entryId === intent.entryId);
				if (index === -1) throw invalid('Queue entry not found');
				this.itemChange(playback, index, now);
				return this.emitPlayback(playback, now);
			}
			case 'queue': {
				if (!Array.isArray(intent.entries)) throw invalid('Invalid queue entries');
				if (intent.mode !== 'next' && intent.mode !== 'end') throw invalid('Invalid queue mode');
				if (intent.entries.length === 0) return this.snapshot(playback, now);
				for (const entry of intent.entries) this.assertMediaInput(entry, 'queue entry');
				const entries = intent.entries.map((entry) => this.buildQueueEntry(entry));
				if (intent.mode === 'next') playback.queue.splice(playback.index + 1, 0, ...entries);
				else playback.queue.push(...entries);
				return this.changeAndEmit(playback, now);
			}
			case 'removeQueue':
				return this.handleRemoveQueue(playback, intent.entryIds, now);
			case 'moveQueue': {
				const from = playback.queue.findIndex((entry) => entry.entryId === intent.entryId);
				if (from === -1) throw invalid('Queue entry not found');
				if (!Number.isFinite(intent.index)) throw invalid('Invalid queue index');
				const target = Math.min(Math.max(0, Math.trunc(intent.index)), playback.queue.length - 1);
				if (target === from) return this.snapshot(playback, now);
				const currentEntryId = playback.queue[playback.index]?.entryId;
				const [entry] = playback.queue.splice(from, 1);
				playback.queue.splice(target, 0, entry!);
				if (currentEntryId) {
					playback.index = playback.queue.findIndex((item) => item.entryId === currentEntryId);
				}
				return this.changeAndEmit(playback, now);
			}
			case 'attachRenderer':
				return this.handleAttachRenderer(playback, intent.deviceId, ctx, now);
			case 'detachRenderer':
				return this.handleDetachRenderer(playback, intent.deviceId ?? ctx.deviceId, ctx, now);
			case 'setIgnoreWait':
				return this.handleSetIgnoreWait(playback, intent.on, ctx, now);
			case 'addMember':
				return this.handleAddMember(playback, intent.userId, ctx, now);
			case 'removeMember':
				return this.handleRemoveMember(playback, intent.userId, ctx, now);
			case 'addInvite':
				return this.handleAddInvite(playback, ctx, now);
			case 'removeInvite':
				return this.handleRemoveInvite(playback, intent.userId, ctx, now);
			case 'setJoinable':
				return this.handleSetJoinable(playback, intent.joinable, intent.name, ctx, now);
			default:
				throw invalid('Unknown playback intent');
		}
	}

	// -------------------------------------------------------------------------
	// Renderer reports
	// -------------------------------------------------------------------------

	reportRenderer(
		id: string,
		report: RendererReportInput,
		ctx: RendererReportContext
	): PlaybackSnapshot | null {
		const playback = this.requirePlayback(id);
		const renderer = playback.renderers.find((item) => item.deviceId === ctx.deviceId);
		if (!renderer || renderer.userId !== ctx.userId) {
			throw new PlaybackContextError(403, 'NOT_RENDERER', 'Device is not a renderer');
		}

		const now = this.now();
		let metadataChanged = false;
		if (
			typeof report.durationSec === 'number' &&
			Number.isFinite(report.durationSec) &&
			report.durationSec > 0 &&
			(typeof playback.media.durationSec !== 'number' || playback.media.durationSec <= 0)
		) {
			playback.media.durationSec = report.durationSec;
			metadataChanged = true;
		}
		if (typeof report.pingMs === 'number' && Number.isFinite(report.pingMs)) {
			const pingMs = Math.min(Math.max(0, report.pingMs), this.maxPingMs);
			if (renderer.pingMs !== pingMs) {
				renderer.pingMs = pingMs;
				metadataChanged = true;
			}
		}
		const currentEntry = playback.queue[playback.index];
		if (report.entryId !== undefined && report.entryId !== currentEntry?.entryId) {
			return this.snapshot(playback, now);
		}

		switch (report.status) {
			case 'ready':
				return this.handleReady(playback, renderer, report, now, metadataChanged);
			case 'buffering':
				return this.handleBuffering(playback, renderer, now, metadataChanged);
			case 'ended': {
				if (!this.advanceNext(playback, now)) return null;
				return this.emitPlayback(playback, now);
			}
			case 'failed':
				return this.handleFailed(playback, renderer, report, now);
			case 'heartbeat':
				playback.lastActivityAt = now;
				if (metadataChanged) return this.emitPlayback(playback, now);
				return this.snapshot(playback, now);
			default:
				throw invalid('Unknown renderer status');
		}
	}

	// -------------------------------------------------------------------------
	// Presence and sweeping
	// -------------------------------------------------------------------------

	deviceOffline(deviceId: string): void {
		const now = this.now();
		for (const playback of [...this.playbacks.values()]) {
			const renderer = playback.renderers.find((item) => item.deviceId === deviceId);
			if (!renderer) continue;
			// Solo keeps the renderer slot until the 90 s orphan rule; a reconnecting
			// client reuses it. Crowd drops offline renderers immediately.
			if (playback.renderers.length <= 1) continue;
			this.removeRenderer(playback, deviceId);
			let stateChanged = false;
			if (playback.state === 'waiting') {
				stateChanged = this.finishWaitAfterRemove(playback, now);
			}
			this.bump(playback, now);
			if (stateChanged) this.writeProgress(playback, now);
			this.emitPlayback(playback, now);
		}
	}

	sweep(): void {
		const now = this.now();
		for (const playback of [...this.playbacks.values()]) {
			if (
				playback.state === 'waiting' &&
				playback.waitingSince !== null &&
				now - playback.waitingSince >= this.waitTimeoutMs
			) {
				const crowd = playback.renderers.length > 1;
				if (playback.resumePlaying) {
					playback.state = 'playing';
					playback.anchorAt = now + (crowd ? this.marginFor(playback) : 0);
				} else {
					playback.state = 'paused';
					playback.anchorAt = now;
				}
				playback.waitingReason = null;
				playback.waitingSince = null;
				this.bump(playback, now);
				this.writeProgress(playback, now);
				this.emitPlayback(playback, now);
			}

			if (playback.state === 'playing' && now - playback.lastProgressAt >= PROGRESS_TICK_MS) {
				this.writeProgress(playback, now);
			}

			if (this.isOrphanStale(playback, now)) {
				this.endPlayback(playback, 'empty', { now });
			}
		}
	}

	// -------------------------------------------------------------------------
	// Intent handlers
	// -------------------------------------------------------------------------

	private handleLeave(
		playback: InternalPlayback,
		userId: string,
		now: number
	): PlaybackSnapshot | null {
		const index = playback.members.findIndex((member) => member.userId === userId);
		if (index === -1) return this.snapshot(playback, now);
		const previousMembers = playback.members.map((member) => member.userId);
		const wasOwner = playback.members[index]!.role === 'owner';
		playback.members.splice(index, 1);
		for (const renderer of [...playback.renderers]) {
			if (renderer.userId === userId) this.removeRenderer(playback, renderer.deviceId);
		}
		if (playback.members.length === 0) {
			return this.endPlayback(playback, 'empty', { now, notify: previousMembers });
		}
		if (wasOwner) this.passOwnership(playback);
		let stateChanged = false;
		if (playback.state === 'waiting') {
			stateChanged = this.finishWaitAfterRemove(playback, now);
		}
		this.bump(playback, now);
		if (stateChanged) this.writeProgress(playback, now);
		return this.emitPlayback(playback, now);
	}

	private handlePause(playback: InternalPlayback, now: number): PlaybackSnapshot {
		if (playback.state === 'paused') return this.snapshot(playback, now);
		const crowd = playback.renderers.length > 1;
		if (crowd && playback.state === 'waiting') {
			if (!playback.resumePlaying) return this.snapshot(playback, now);
			playback.resumePlaying = false;
			return this.changeAndEmit(playback, now);
		}
		playback.positionSec = this.pos(playback, now);
		playback.anchorAt = now;
		playback.state = 'paused';
		playback.waitingReason = null;
		playback.waitingSince = null;
		playback.resumePlaying = false;
		return this.changeAndEmit(playback, now, true);
	}

	private handleUnpause(playback: InternalPlayback, now: number): PlaybackSnapshot {
		if (playback.state === 'playing') return this.snapshot(playback, now);
		const crowd = playback.renderers.length > 1;
		if (playback.state === 'waiting') {
			if (playback.resumePlaying) return this.snapshot(playback, now);
			playback.resumePlaying = true;
			return this.changeAndEmit(playback, now);
		}
		playback.state = 'playing';
		playback.anchorAt = crowd ? now + this.marginFor(playback) : now;
		playback.waitingReason = null;
		playback.waitingSince = null;
		playback.resumePlaying = true;
		return this.changeAndEmit(playback, now, true);
	}

	private handleSeek(
		playback: InternalPlayback,
		positionSec: number,
		now: number
	): PlaybackSnapshot {
		const crowd = playback.renderers.length > 1;
		if (!crowd) {
			playback.positionSec = positionSec;
			playback.anchorAt = now;
			return this.changeAndEmit(playback, now, true);
		}
		const wasPlaying = playback.state === 'playing';
		playback.positionSec = positionSec;
		playback.anchorAt = now;
		playback.state = 'waiting';
		playback.waitingReason = 'seek';
		playback.waitingSince = now;
		playback.resumePlaying = wasPlaying;
		for (const renderer of playback.renderers) {
			renderer.ready = false;
			renderer.buffering = false;
		}
		return this.changeAndEmit(playback, now, true);
	}

	private handleRemoveQueue(
		playback: InternalPlayback,
		entryIds: string[],
		now: number
	): PlaybackSnapshot | null {
		const ids = new Set(entryIds ?? []);
		if (ids.size === 0) return this.snapshot(playback, now);
		const currentEntryId = playback.queue[playback.index]?.entryId;
		const oldIndex = playback.index;
		const nextQueue = playback.queue.filter((entry) => !ids.has(entry.entryId));
		if (nextQueue.length === playback.queue.length) return this.snapshot(playback, now);
		if (nextQueue.length === 0) {
			playback.queue = nextQueue;
			playback.index = 0;
			return this.endPlayback(playback, 'empty', { now });
		}
		if (currentEntryId && nextQueue.some((entry) => entry.entryId === currentEntryId)) {
			playback.queue = nextQueue;
			playback.index = nextQueue.findIndex((entry) => entry.entryId === currentEntryId);
			return this.changeAndEmit(playback, now);
		}
		playback.queue = nextQueue;
		const newIndex = oldIndex < nextQueue.length ? oldIndex : nextQueue.length - 1;
		this.itemChange(playback, newIndex, now);
		return this.emitPlayback(playback, now);
	}

	private handleAttachRenderer(
		playback: InternalPlayback,
		deviceId: string,
		ctx: IntentContext,
		now: number
	): PlaybackSnapshot {
		if (!deviceId) throw invalid('Missing renderer device');
		if (playback.renderers.some((renderer) => renderer.deviceId === deviceId)) {
			return this.snapshot(playback, now);
		}
		this.detachDeviceFromOtherPlaybacks(deviceId, playback.id, now);
		const renderer: InternalRenderer = {
			deviceId,
			name: ctx.targetDeviceName ?? deviceId,
			userId: ctx.userId,
			ready: false,
			buffering: false,
			ignoreWait: false,
			pingMs: this.defaultPingMs
		};
		if (playback.state === 'playing') {
			playback.positionSec = this.pos(playback, now);
			playback.anchorAt = now;
			playback.state = 'waiting';
			playback.waitingReason = 'load';
			playback.waitingSince = now;
			playback.resumePlaying = true;
			playback.renderers.push(renderer);
			return this.changeAndEmit(playback, now, true);
		}
		if (playback.state === 'paused') {
			playback.positionSec = this.pos(playback, now);
			playback.anchorAt = now;
			playback.state = 'waiting';
			playback.waitingReason = 'load';
			playback.waitingSince = now;
			playback.resumePlaying = false;
			playback.renderers.push(renderer);
			return this.changeAndEmit(playback, now, true);
		}
		playback.renderers.push(renderer);
		return this.changeAndEmit(playback, now);
	}

	private handleDetachRenderer(
		playback: InternalPlayback,
		deviceId: string,
		ctx: IntentContext,
		now: number
	): PlaybackSnapshot {
		if (!deviceId) throw invalid('Missing renderer device');
		if (deviceId !== ctx.deviceId && !this.isOwner(playback, ctx.userId)) {
			throw forbidden('Only the owner can detach another device');
		}
		if (!this.removeRenderer(playback, deviceId)) return this.snapshot(playback, now);
		let stateChanged = false;
		if (playback.state === 'waiting') {
			stateChanged = this.finishWaitAfterRemove(playback, now);
		}
		return this.changeAndEmit(playback, now, stateChanged);
	}

	private handleSetIgnoreWait(
		playback: InternalPlayback,
		on: boolean,
		ctx: IntentContext,
		now: number
	): PlaybackSnapshot {
		const renderer = playback.renderers.find((item) => item.deviceId === ctx.deviceId);
		if (!renderer) throw new PlaybackContextError(403, 'NOT_RENDERER', 'Device is not a renderer');
		if (renderer.ignoreWait === on) return this.snapshot(playback, now);
		renderer.ignoreWait = on;
		let stateChanged = false;
		if (on && playback.state === 'waiting') {
			stateChanged = this.checkAllReady(playback, now);
		}
		return this.changeAndEmit(playback, now, stateChanged);
	}

	private handleAddMember(
		playback: InternalPlayback,
		userId: string,
		ctx: IntentContext,
		now: number
	): PlaybackSnapshot {
		if (!this.isOwner(playback, ctx.userId)) throw forbidden('Only the owner can add members');
		if (!ctx.member) {
			throw new PlaybackContextError(404, 'USER_NOT_FOUND', 'User not found');
		}
		if (this.isMember(playback, ctx.member.userId)) return this.snapshot(playback, now);
		playback.members.push({
			userId: ctx.member.userId,
			name: ctx.member.name,
			role: 'member',
			joinedAt: now
		});
		this.bump(playback, now);
		return this.emitPlayback(playback, now);
	}

	private handleRemoveMember(
		playback: InternalPlayback,
		userId: string,
		ctx: IntentContext,
		now: number
	): PlaybackSnapshot | null {
		if (!this.isOwner(playback, ctx.userId)) throw forbidden('Only the owner can remove members');
		const index = playback.members.findIndex((member) => member.userId === userId);
		if (index === -1) return this.snapshot(playback, now);
		const previousMembers = playback.members.map((member) => member.userId);
		const wasOwner = playback.members[index]!.role === 'owner';
		playback.members.splice(index, 1);
		playback.invites = playback.invites.filter((invite) => invite.userId !== userId);
		for (const renderer of [...playback.renderers]) {
			if (renderer.userId === userId) this.removeRenderer(playback, renderer.deviceId);
		}
		if (playback.members.length === 0 || playback.renderers.length === 0) {
			return this.endPlayback(playback, 'empty', { now, notify: previousMembers });
		}
		if (wasOwner) this.passOwnership(playback);
		let stateChanged = false;
		if (playback.state === 'waiting') {
			stateChanged = this.finishWaitAfterRemove(playback, now);
		}
		this.bump(playback, now);
		if (stateChanged) this.writeProgress(playback, now);
		const snapshot = this.emitPlayback(playback, now);
		this.hub.sendToUser(userId, 'playbackGone', { id: playback.id, reason: 'empty' });
		return snapshot;
	}

	private handleAddInvite(
		playback: InternalPlayback,
		ctx: IntentContext,
		now: number
	): PlaybackSnapshot {
		if (!this.isOwner(playback, ctx.userId)) throw forbidden('Only the owner can invite users');
		if (!ctx.member) {
			throw new PlaybackContextError(404, 'USER_NOT_FOUND', 'User not found');
		}
		if (this.isMember(playback, ctx.member.userId)) return this.snapshot(playback, now);
		if (this.isInvited(playback, ctx.member.userId)) return this.snapshot(playback, now);
		playback.invites.push({
			userId: ctx.member.userId,
			name: ctx.member.name,
			invitedAt: now
		});
		this.bump(playback, now);
		return this.emitPlayback(playback, now);
	}

	private handleRemoveInvite(
		playback: InternalPlayback,
		userId: string,
		ctx: IntentContext,
		now: number
	): PlaybackSnapshot {
		if (!this.isOwner(playback, ctx.userId)) {
			throw forbidden('Only the owner can remove invites');
		}
		const index = playback.invites.findIndex((invite) => invite.userId === userId);
		if (index === -1) return this.snapshot(playback, now);
		playback.invites.splice(index, 1);
		this.bump(playback, now);
		const snapshot = this.emitPlayback(playback, now);
		if (!this.isMember(playback, userId) && playback.joinable) {
			this.hub.sendToUser(userId, 'playbackGone', { id: playback.id, reason: 'empty' });
		}
		return snapshot;
	}

	private handleSetJoinable(
		playback: InternalPlayback,
		joinable: boolean,
		name: string | undefined,
		ctx: IntentContext,
		now: number
	): PlaybackSnapshot {
		if (!this.isOwner(playback, ctx.userId)) {
			throw forbidden('Only the owner can change join settings');
		}
		if (typeof joinable !== 'boolean') throw invalid('Invalid joinable value');
		const wasJoinable = playback.joinable;
		let changed = false;
		if (playback.joinable !== joinable) {
			playback.joinable = joinable;
			changed = true;
		}
		if (name !== undefined) {
			const trimmed = name.trim();
			const nextName = trimmed.length > 0 ? trimmed : undefined;
			if (playback.name !== nextName) {
				if (nextName === undefined) delete playback.name;
				else playback.name = nextName;
				changed = true;
			}
		}
		if (!changed) return this.snapshot(playback, now);
		const closing = wasJoinable && !playback.joinable;
		const closedInvitees = closing ? this.nonMemberInvitees(playback) : [];
		this.bump(playback, now);
		const snapshot = this.emitPlayback(playback, now);
		for (const userId of closedInvitees) {
			this.hub.sendToUser(userId, 'playbackGone', { id: playback.id, reason: 'empty' });
		}
		return snapshot;
	}

	// -------------------------------------------------------------------------
	// Renderer report handlers
	// -------------------------------------------------------------------------

	private handleReady(
		playback: InternalPlayback,
		renderer: InternalRenderer,
		report: RendererReportInput,
		now: number,
		metadataChanged: boolean
	): PlaybackSnapshot {
		const solo = playback.renderers.length <= 1;
		if (solo) {
			const flagsChanged = !renderer.ready || renderer.buffering || renderer.failed !== undefined;
			renderer.ready = true;
			renderer.buffering = false;
			renderer.failed = undefined;
			let stateChanged = false;
			if (playback.state === 'waiting') {
				playback.state = playback.resumePlaying ? 'playing' : 'paused';
				playback.anchorAt = now;
				playback.waitingReason = null;
				playback.waitingSince = null;
				stateChanged = true;
			}
			if (!flagsChanged && !stateChanged && !metadataChanged) {
				return this.snapshot(playback, now);
			}
			this.bump(playback, now);
			if (stateChanged) this.writeProgress(playback, now);
			return this.emitPlayback(playback, now);
		}

		const isPlaying = report.isPlaying === true;
		const when =
			typeof report.when === 'number' && Number.isFinite(report.when) ? report.when : null;
		const elapsed = when !== null && Math.abs(now - when) <= WHEN_TOLERANCE_MS ? now - when : 0;
		const reportedBase =
			typeof report.positionSec === 'number' && Number.isFinite(report.positionSec)
				? report.positionSec
				: playback.positionSec;
		const effective = reportedBase + (isPlaying ? Math.max(0, elapsed) / 1000 : 0);
		const expected = this.pos(playback, now);
		const tolerance = isPlaying ? CATCH_UP_TOLERANCE_SEC : WAIT_TOLERANCE_SEC;
		if (Math.abs(effective - expected) > tolerance) {
			const flagsChanged = renderer.ready || renderer.buffering;
			renderer.ready = false;
			renderer.buffering = false;
			if (!flagsChanged && !metadataChanged) return this.snapshot(playback, now);
			this.bump(playback, now);
			return this.emitPlayback(playback, now);
		}

		const flagsChanged = !renderer.ready || renderer.buffering || renderer.failed !== undefined;
		renderer.ready = true;
		renderer.buffering = false;
		renderer.failed = undefined;
		let stateChanged = false;
		if (playback.state === 'waiting') {
			stateChanged = this.checkAllReady(playback, now);
		}
		if (!flagsChanged && !stateChanged && !metadataChanged) {
			return this.snapshot(playback, now);
		}
		this.bump(playback, now);
		if (stateChanged) this.writeProgress(playback, now);
		return this.emitPlayback(playback, now);
	}

	private handleBuffering(
		playback: InternalPlayback,
		renderer: InternalRenderer,
		now: number,
		metadataChanged: boolean
	): PlaybackSnapshot {
		const flagsChanged = !renderer.buffering || renderer.ready || renderer.failed !== undefined;
		renderer.buffering = true;
		renderer.ready = false;
		renderer.failed = undefined;
		let stateChanged = false;
		if (playback.state === 'playing') {
			playback.positionSec = this.pos(playback, now);
			playback.anchorAt = now;
			playback.state = 'waiting';
			playback.waitingReason = 'buffer';
			playback.waitingSince = now;
			playback.resumePlaying = true;
			stateChanged = true;
		} else if (playback.state === 'paused') {
			playback.anchorAt = now;
			playback.state = 'waiting';
			playback.waitingReason = 'buffer';
			playback.waitingSince = now;
			playback.resumePlaying = false;
			stateChanged = true;
		} else if (playback.state === 'idle') {
			playback.anchorAt = now;
			playback.state = 'waiting';
			playback.waitingReason = 'buffer';
			playback.waitingSince = now;
			playback.resumePlaying = false;
			stateChanged = true;
		}
		if (!flagsChanged && !stateChanged && !metadataChanged) {
			return this.snapshot(playback, now);
		}
		this.bump(playback, now);
		if (stateChanged) this.writeProgress(playback, now);
		return this.emitPlayback(playback, now);
	}

	private handleFailed(
		playback: InternalPlayback,
		renderer: InternalRenderer,
		report: RendererReportInput,
		now: number
	): PlaybackSnapshot | null {
		const error = report.error ?? 'Playback failed';
		if (playback.renderers.length <= 1) {
			return this.endPlayback(playback, 'failed', { now, error });
		}
		this.removeRenderer(playback, renderer.deviceId);
		if (playback.renderers.length === 0) {
			return this.endPlayback(playback, 'failed', { now, error });
		}
		let stateChanged = false;
		if (playback.state === 'waiting') {
			stateChanged = this.finishWaitAfterRemove(playback, now);
		}
		this.bump(playback, now);
		if (stateChanged) this.writeProgress(playback, now);
		return this.emitPlayback(playback, now);
	}

	// -------------------------------------------------------------------------
	// State helpers
	// -------------------------------------------------------------------------

	private itemChange(playback: InternalPlayback, newIndex: number, now: number): void {
		const oldMedia = playback.media;
		const shouldResume =
			playback.state === 'playing' || (playback.state === 'waiting' && playback.resumePlaying);
		this.writeProgress(playback, now, { media: oldMedia, positionSec: this.pos(playback, now) });
		playback.index = newIndex;
		playback.media = this.mediaFromEntry(playback.queue[newIndex]!);
		playback.positionSec = 0;
		playback.anchorAt = now;
		playback.state = 'waiting';
		playback.waitingReason = 'load';
		playback.waitingSince = now;
		playback.resumePlaying = shouldResume;
		for (const renderer of playback.renderers) {
			renderer.ready = false;
			renderer.buffering = false;
			renderer.failed = undefined;
		}
		this.bump(playback, now);
	}

	private advanceNext(playback: InternalPlayback, now: number): boolean {
		let nextIndex: number;
		if (playback.index + 1 < playback.queue.length) {
			nextIndex = playback.index + 1;
		} else if (playback.repeat === 'all') {
			nextIndex = 0;
		} else if (playback.repeat === 'one') {
			nextIndex = playback.index;
		} else {
			this.endPlayback(playback, 'ended', { now });
			return false;
		}
		this.itemChange(playback, nextIndex, now);
		return true;
	}

	private advancePrevious(playback: InternalPlayback, now: number): void {
		let previousIndex: number;
		if (this.pos(playback, now) > 3) {
			previousIndex = playback.index;
		} else if (playback.index > 0) {
			previousIndex = playback.index - 1;
		} else {
			previousIndex = playback.repeat === 'all' ? playback.queue.length - 1 : 0;
		}
		this.itemChange(playback, previousIndex, now);
	}

	private checkAllReady(playback: InternalPlayback, now: number): boolean {
		if (playback.state !== 'waiting') return false;
		const blocking = playback.renderers.filter((renderer) => !renderer.ignoreWait);
		if (!blocking.every((renderer) => renderer.ready)) return false;
		if (playback.resumePlaying) {
			playback.state = 'playing';
			playback.anchorAt = now + this.marginFor(playback);
		} else {
			playback.state = 'paused';
			playback.anchorAt = now;
		}
		playback.waitingReason = null;
		playback.waitingSince = null;
		return true;
	}

	private finishWaitAfterRemove(playback: InternalPlayback, now: number): boolean {
		if (playback.state !== 'waiting') return false;
		if (playback.renderers.length <= 1) {
			playback.state = playback.resumePlaying ? 'playing' : 'paused';
			playback.anchorAt = now;
			playback.waitingReason = null;
			playback.waitingSince = null;
			return true;
		}
		return this.checkAllReady(playback, now);
	}

	private passOwnership(playback: InternalPlayback): void {
		const next = playback.members[0];
		if (!next) return;
		for (const member of playback.members) {
			member.role = member.userId === next.userId ? 'owner' : 'member';
		}
		playback.ownerUserId = next.userId;
	}

	private detachDeviceFromOtherPlaybacks(
		deviceId: string,
		keepPlaybackId: string | null,
		now: number
	): void {
		for (const playback of [...this.playbacks.values()]) {
			if (playback.id === keepPlaybackId) continue;
			if (!playback.renderers.some((renderer) => renderer.deviceId === deviceId)) continue;
			this.removeRenderer(playback, deviceId);
			if (playback.renderers.length === 0) {
				this.endPlayback(playback, 'empty', { now });
				continue;
			}
			let stateChanged = false;
			if (playback.state === 'waiting') {
				stateChanged = this.finishWaitAfterRemove(playback, now);
			}
			this.changeAndEmit(playback, now, stateChanged);
		}
	}

	private removeRenderer(playback: InternalPlayback, deviceId: string): boolean {
		const index = playback.renderers.findIndex((renderer) => renderer.deviceId === deviceId);
		if (index === -1) return false;
		playback.renderers.splice(index, 1);
		return true;
	}

	private endPlayback(
		playback: InternalPlayback,
		reason: 'stopped' | 'ended' | 'failed' | 'empty',
		options: {
			now: number;
			error?: string;
			completed?: boolean;
			positionSec?: number;
			notify?: string[];
		}
	): null {
		const now = options.now;
		const positionSec = clampPosition(options.positionSec ?? this.pos(playback, now));
		const completed = options.completed ?? (reason === 'ended' ? true : undefined);
		const recipients = new Set<string>(options.notify ?? playback.members.map((m) => m.userId));
		for (const userId of this.viewers(playback)) recipients.add(userId);
		this.playbacks.delete(playback.id);
		this.writeProgress(playback, now, {
			positionSec,
			...(completed !== undefined ? { completed } : {})
		});
		const payload: Record<string, unknown> = { id: playback.id, reason };
		if (options.error !== undefined) payload.error = options.error;
		for (const userId of recipients) {
			this.hub.sendToUser(userId, 'playbackGone', payload);
		}
		return null;
	}

	private changeAndEmit(
		playback: InternalPlayback,
		now: number,
		writeProgress = false
	): PlaybackSnapshot {
		this.bump(playback, now);
		if (writeProgress) this.writeProgress(playback, now);
		return this.emitPlayback(playback, now);
	}

	private bump(playback: InternalPlayback, now: number): void {
		playback.revision += 1;
		playback.updatedAt = new Date(now).toISOString();
		playback.lastActivityAt = now;
	}

	private pos(playback: InternalPlayback, now: number): number {
		return positionAt(playback.state, playback.positionSec, playback.anchorAt, now);
	}

	private marginFor(playback: InternalPlayback): number {
		return computeMargin(
			playback.renderers.map((renderer) => renderer.pingMs),
			this.defaultPingMs,
			this.marginOption
		);
	}

	private emitPlayback(playback: InternalPlayback, now: number): PlaybackSnapshot {
		const snapshot = this.snapshot(playback, now);
		for (const userId of this.viewers(playback)) {
			this.hub.sendToUser(userId, 'playback', snapshot);
		}
		return snapshot;
	}

	private viewers(playback: InternalPlayback): string[] {
		const result = new Set<string>();
		for (const member of playback.members) result.add(member.userId);
		if (playback.joinable) {
			for (const userId of this.nonMemberInvitees(playback)) result.add(userId);
		}
		return [...result];
	}

	private nonMemberInvitees(playback: InternalPlayback): string[] {
		const result = new Set<string>();
		for (const invite of playback.invites) {
			if (!this.isMember(playback, invite.userId)) result.add(invite.userId);
		}
		return [...result];
	}

	private writeProgress(
		playback: InternalPlayback,
		now: number,
		options: { completed?: boolean; positionSec?: number; media?: PlaybackMedia } = {}
	): void {
		playback.lastProgressAt = now;
		const media = options.media ?? playback.media;
		const durationSec = media.durationSec;
		if (typeof durationSec !== 'number' || !Number.isFinite(durationSec) || durationSec <= 0) {
			return;
		}
		const positionSec = clampPosition(options.positionSec ?? this.pos(playback, now));
		const completed = options.completed ?? positionSec >= durationSec * 0.95;
		const input: ProgressWriteInput = {
			kind: media.kind,
			fileId: media.fileId,
			positionSec,
			durationSec,
			completed
		};
		for (const userId of this.watchers(playback)) {
			try {
				const result = this.progressWriter(userId, input);
				if (result && typeof (result as Promise<unknown>).then === 'function') {
					(result as Promise<unknown>).catch((error) => {
						logger.warn(
							{ err: error, userId, fileId: media.fileId },
							'[PlaybackContext] Progress write failed'
						);
					});
				}
			} catch (error) {
				logger.warn(
					{ err: error, userId, fileId: media.fileId },
					'[PlaybackContext] Progress write failed'
				);
			}
		}
	}

	private watchers(playback: InternalPlayback): string[] {
		const result = new Set<string>();
		result.add(playback.ownerUserId);
		for (const renderer of playback.renderers) {
			if (playback.members.some((member) => member.userId === renderer.userId)) {
				result.add(renderer.userId);
			}
		}
		return [...result];
	}

	private snapshot(playback: InternalPlayback, now: number): PlaybackSnapshot {
		const snapshot: PlaybackSnapshot = {
			id: playback.id,
			revision: playback.revision,
			ownerUserId: playback.ownerUserId,
			state: playback.state,
			waitingReason: playback.state === 'waiting' ? playback.waitingReason : null,
			positionSec: clampPosition(playback.positionSec),
			anchorAt: playback.anchorAt,
			crowd: playback.renderers.length > 1,
			serverTime: now,
			media: { ...playback.media },
			queue: playback.queue.map((entry) => ({ ...entry })),
			index: playback.index,
			repeat: playback.repeat,
			members: playback.members.map((member) => ({
				userId: member.userId,
				name: member.name,
				role: member.role
			})),
			invites: playback.invites.map((invite) => ({
				userId: invite.userId,
				name: invite.name
			})),
			renderers: playback.renderers.map((renderer): SnapshotRenderer => {
				const out: SnapshotRenderer = {
					deviceId: renderer.deviceId,
					name: renderer.name,
					ready: renderer.ready,
					buffering: renderer.buffering,
					ignoreWait: renderer.ignoreWait,
					pingMs: renderer.pingMs
				};
				if (renderer.failed) out.failed = true;
				return out;
			}),
			joinable: playback.joinable,
			updatedAt: playback.updatedAt
		};
		if (playback.name !== undefined) snapshot.name = playback.name;
		return snapshot;
	}

	private isMember(playback: InternalPlayback, userId: string): boolean {
		return playback.members.some((member) => member.userId === userId);
	}

	private isInvited(playback: InternalPlayback, userId: string): boolean {
		return playback.invites.some((invite) => invite.userId === userId);
	}

	private canView(playback: InternalPlayback, userId: string): boolean {
		return (
			this.isMember(playback, userId) || (playback.joinable && this.isInvited(playback, userId))
		);
	}

	private isOwner(playback: InternalPlayback, userId: string): boolean {
		return playback.members.some((member) => member.userId === userId && member.role === 'owner');
	}

	private requirePlayback(id: string): InternalPlayback {
		const playback = this.playbacks.get(id);
		if (!playback) throw notFound();
		return playback;
	}

	private isRendererAttached(renderer: InternalRenderer, lastActivityAt: number): boolean {
		if (!this.hub.isOnline(renderer.deviceId)) return false;
		const startedAt = this.hub.connectionStartedAt(renderer.deviceId);
		if (startedAt === null) return false;
		return startedAt <= lastActivityAt + ORPHAN_CONNECTION_EPSILON_MS;
	}

	private isOrphanStale(playback: InternalPlayback, now: number): boolean {
		if (now - playback.lastActivityAt <= ORPHAN_TIMEOUT_MS) return false;
		return !playback.renderers.some((renderer) =>
			this.isRendererAttached(renderer, playback.lastActivityAt)
		);
	}

	private assertMediaInput(entry: QueueInput, field: string): void {
		if (!entry || (entry.kind !== 'movie' && entry.kind !== 'episode')) {
			throw invalid(`Invalid ${field} kind`);
		}
		if (typeof entry.fileId !== 'string' || entry.fileId.length === 0) {
			throw invalid(`Invalid ${field} fileId`);
		}
		if (
			entry.durationSec !== undefined &&
			(typeof entry.durationSec !== 'number' ||
				!Number.isFinite(entry.durationSec) ||
				entry.durationSec < 0)
		) {
			throw invalid(`Invalid ${field} duration`);
		}
	}

	private buildQueueEntry(entry: QueueInput): QueueEntry {
		const out: QueueEntry = {
			entryId: randomUUID(),
			kind: entry.kind,
			fileId: entry.fileId
		};
		if (entry.title !== undefined) out.title = entry.title;
		if (entry.subtitle !== undefined) out.subtitle = entry.subtitle;
		if (entry.durationSec !== undefined) out.durationSec = entry.durationSec;
		return out;
	}

	private mediaFromEntry(entry: QueueEntry): PlaybackMedia {
		const media: PlaybackMedia = {
			kind: entry.kind as MediaKind,
			fileId: entry.fileId,
			title: entry.title ?? ''
		};
		if (entry.subtitle !== undefined) media.subtitle = entry.subtitle;
		if (entry.durationSec !== undefined) media.durationSec = entry.durationSec;
		return media;
	}
}
