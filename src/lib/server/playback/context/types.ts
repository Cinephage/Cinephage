/** Public shapes for the in-memory playback context model. */

import type { RealtimeHub } from '#lib/server/realtime/hub.js';

export type PlaybackState = 'idle' | 'playing' | 'paused' | 'waiting';
export type WaitingReason = 'load' | 'seek' | 'buffer';
export type RepeatMode = 'off' | 'all' | 'one';
export type MediaKind = 'movie' | 'episode';
export type RendererStatus = 'ready' | 'buffering' | 'ended' | 'failed' | 'heartbeat';

export interface PlaybackMedia {
	kind: MediaKind;
	fileId: string;
	title: string;
	subtitle?: string;
	durationSec?: number;
}

export interface QueueInput {
	kind: MediaKind;
	fileId: string;
	title?: string;
	subtitle?: string;
	durationSec?: number;
}

export interface QueueEntry {
	entryId: string;
	kind: MediaKind;
	fileId: string;
	title?: string;
	subtitle?: string;
	durationSec?: number;
}

export interface SnapshotMember {
	userId: string;
	name: string;
	role: 'owner' | 'member';
}

export interface SnapshotInvite {
	userId: string;
	name: string;
}

export interface SnapshotRenderer {
	deviceId: string;
	name: string;
	ready: boolean;
	buffering: boolean;
	ignoreWait: boolean;
	pingMs: number;
	failed?: boolean;
}

export interface PlaybackSnapshot {
	id: string;
	revision: number;
	ownerUserId: string;
	state: PlaybackState;
	waitingReason: WaitingReason | null;
	positionSec: number;
	anchorAt: number;
	crowd: boolean;
	serverTime: number;
	media: PlaybackMedia;
	queue: QueueEntry[];
	index: number;
	repeat: RepeatMode;
	members: SnapshotMember[];
	invites: SnapshotInvite[];
	renderers: SnapshotRenderer[];
	joinable: boolean;
	name?: string;
	updatedAt: string;
}

export interface ProgressWriteInput {
	kind: MediaKind;
	fileId: string;
	positionSec: number;
	durationSec: number;
	completed: boolean;
}

export type ProgressWriter = (userId: string, input: ProgressWriteInput) => void | Promise<unknown>;

export interface PlaybackContextOptions {
	now?: () => number;
	sweepIntervalMs?: number;
	waitTimeoutMs?: number;
	marginMs?: number | ((maxPingMs: number) => number);
	defaultPingMs?: number;
	maxPingMs?: number;
	progressWriter?: ProgressWriter;
	hub?: RealtimeHub;
}

export interface CreatePlaybackParams {
	userId: string;
	userName: string;
	deviceId: string;
	deviceName: string;
	targetDeviceId?: string;
	targetDeviceName?: string;
	media: QueueInput;
	queue?: QueueInput[];
	index?: number;
	startAtSec?: number;
	autoplay?: boolean;
}

export type PlaybackIntent =
	| { intent: 'join' }
	| { intent: 'leave' }
	| { intent: 'pause' }
	| { intent: 'unpause' }
	| { intent: 'seek'; positionSec: number }
	| { intent: 'stop' }
	| { intent: 'setRepeat'; mode: RepeatMode }
	| { intent: 'next' }
	| { intent: 'previous' }
	| { intent: 'setItem'; entryId: string }
	| { intent: 'queue'; entries: QueueInput[]; mode: 'next' | 'end' }
	| { intent: 'removeQueue'; entryIds: string[] }
	| { intent: 'moveQueue'; entryId: string; index: number }
	| { intent: 'attachRenderer'; deviceId: string }
	| { intent: 'detachRenderer'; deviceId?: string }
	| { intent: 'setIgnoreWait'; on: boolean }
	| { intent: 'addMember'; userId: string }
	| { intent: 'removeMember'; userId: string }
	| { intent: 'addInvite'; userId: string }
	| { intent: 'removeInvite'; userId: string }
	| { intent: 'setJoinable'; joinable: boolean; name?: string };

export interface IntentContext {
	userId: string;
	userName?: string;
	deviceId: string;
	targetDeviceName?: string;
	member?: { userId: string; name: string } | null;
}

export interface RendererReportInput {
	status: RendererStatus;
	positionSec?: number;
	when?: number;
	isPlaying?: boolean;
	entryId?: string;
	durationSec?: number;
	error?: string;
	pingMs?: number;
}

export interface RendererReportContext {
	userId: string;
	deviceId: string;
}
