/** In-memory registry of active player Live TV play sessions. */

import { randomUUID } from 'node:crypto';

export interface PlaySession {
	id: string;
	userId: string;
	lineupItemId: string;
	createdAt: number;
	expiresAt: number;
}

export type StopSessionResult = 'stopped' | 'missing' | 'forbidden';

export class PlaySessionService {
	private readonly sessions = new Map<string, PlaySession>();

	constructor(private readonly now: () => number = () => Date.now()) {}

	private sweep(): void {
		const now = this.now();
		for (const [id, session] of this.sessions) {
			if (session.expiresAt <= now) this.sessions.delete(id);
		}
	}

	create(input: { userId: string; lineupItemId: string; ttlMs: number }): PlaySession {
		this.sweep();
		const now = this.now();
		const session: PlaySession = {
			id: `ps_${randomUUID()}`,
			userId: input.userId,
			lineupItemId: input.lineupItemId,
			createdAt: now,
			expiresAt: now + input.ttlMs
		};
		this.sessions.set(session.id, session);
		return session;
	}

	get(id: string): PlaySession | null {
		const session = this.sessions.get(id);
		if (!session) return null;
		if (session.expiresAt <= this.now()) {
			this.sessions.delete(id);
			return null;
		}
		return session;
	}

	stop(id: string, userId: string): StopSessionResult {
		const session = this.get(id);
		if (!session) return 'missing';
		if (session.userId !== userId) return 'forbidden';
		this.sessions.delete(id);
		return 'stopped';
	}

	count(): number {
		this.sweep();
		return this.sessions.size;
	}

	clear(): void {
		this.sessions.clear();
	}
}

let singleton: PlaySessionService | null = null;

export function getPlaySessionService(): PlaySessionService {
	singleton ??= new PlaySessionService();
	return singleton;
}
