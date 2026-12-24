/**
 * Connection store - the agents an admin configured for the instance, and the
 * ones each user set up for themselves.
 *
 * Responsibilities kept here (and nowhere else): persistence, encryption of
 * the provider config at rest, redaction for the API, and the rule that a
 * blank secret on update means "keep the stored one". Delivery and transport
 * know nothing about any of it.
 */

import { and, asc, desc, eq, inArray, isNull, lt, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { db } from '#lib/server/db/index.js';
import { notificationConnections, notificationDeliveries } from '#lib/server/db/schema.js';
import {
	decryptCredential,
	encryptCredential,
	isEncryptedCredential
} from '#lib/server/crypto/credentialsCrypto.js';
import {
	ALL_EVENTS,
	PERSONAL_ADMIN_EVENTS,
	PERSONAL_EVENTS,
	SUBSCRIBABLE_EVENTS
} from './events.js';
import { getNotificationAgent } from './registry.js';
import type { AgentConfig, AgentNetworkPolicy, RenderedNotification } from './agent.js';

const CONFIG_PURPOSE = 'notification-config';

/** Enough for every device someone owns, not enough to turn one event into a flood. */
export const MAX_PERSONAL_CONNECTIONS = 10;

export interface NotificationConnectionInput {
	name: string;
	provider: string;
	enabled?: boolean;
	events: string[];
	config: AgentConfig;
}

export interface NotificationConnectionPublic {
	id: string;
	name: string;
	provider: string;
	enabled: boolean;
	events: string[];
	config: AgentConfig;
	/** Secret field keys that hold a stored value (the value itself is never returned). */
	configuredSecrets: string[];
	consecutiveFailures: number;
	disabledUntil: string | null;
	lastSuccessAt: string | null;
	lastAttemptAt: string | null;
	lastError: string | null;
	createdAt: string;
	updatedAt: string;
}

export interface NotificationConnectionRecord extends NotificationConnectionPublic {
	/** Decrypted config, including secrets - server-side use only. */
	config: AgentConfig;
	/** The user it belongs to; null = instance-wide. */
	userId: string | null;
}

export interface NotificationDeliveryRecord {
	id: string;
	connectionId: string;
	event: string;
	ok: boolean;
	statusCode: number | null;
	error: string | null;
	durationMs: number | null;
	/** The rendered message that was sent, kept for retry and inspection. */
	message: RenderedNotification | null;
	createdAt: string;
	connectionName?: string | null;
	connectionProvider?: string | null;
}

function encryptConfig(connectionId: string, config: AgentConfig): string {
	return encryptCredential(CONFIG_PURPOSE, connectionId, JSON.stringify(config));
}

function decryptConfig(connectionId: string, stored: string): AgentConfig {
	const raw = isEncryptedCredential(stored)
		? decryptCredential(
				CONFIG_PURPOSE,
				connectionId,
				stored,
				`notification-connection:${connectionId}`
			)
		: stored;
	if (!raw) return {};
	try {
		const parsed = JSON.parse(raw);
		return parsed && typeof parsed === 'object' ? (parsed as AgentConfig) : {};
	} catch {
		return {};
	}
}

function sanitizeEvents(events: string[] | undefined, allowed: readonly string[]): string[] {
	if (!events || events.length === 0) return [...allowed];
	if (events.includes(ALL_EVENTS)) return [ALL_EVENTS];
	const unique = [...new Set(events)].filter((event) => allowed.includes(event));
	return unique.length > 0 ? unique : [...allowed];
}

/** Drops unknown keys and coerces booleans/numbers, keeping the shape stable. */
function sanitizeConfig(providerId: string, config: AgentConfig): AgentConfig {
	const agent = getNotificationAgent(providerId);
	if (!agent) return {};
	const clean: AgentConfig = {};
	for (const field of agent.fields) {
		const value = config[field.key];
		if (field.type === 'boolean') {
			clean[field.key] = value === true || value === 'true';
			continue;
		}
		if (field.type === 'number') {
			const numeric = Number(value);
			clean[field.key] = Number.isFinite(numeric) ? numeric : (field.default ?? 0);
			continue;
		}
		if (value === undefined || value === null) continue;
		clean[field.key] = String(value).trim();
	}
	return clean;
}

/** A blank secret field on update keeps the stored value; everything else replaces. */
function preserveSecrets(
	providerId: string,
	incoming: AgentConfig,
	existing: AgentConfig
): AgentConfig {
	const agent = getNotificationAgent(providerId);
	if (!agent) return incoming;
	const merged: AgentConfig = { ...incoming };
	for (const field of agent.fields) {
		if (!field.secret) continue;
		if (!merged[field.key] && existing[field.key]) merged[field.key] = existing[field.key];
	}
	return merged;
}

function missingRequiredFields(providerId: string, config: AgentConfig): string[] {
	const agent = getNotificationAgent(providerId);
	if (!agent) return ['provider'];
	return agent.fields
		.filter((field) => field.required && !config[field.key])
		.map((field) => field.key);
}

/**
 * Field-shape validation. Only the rules a transport actually depends on live
 * here - a URL that can never resolve is worth refusing at save time instead
 * of discovering it as a failed delivery at 3am.
 */
function invalidFieldErrors(providerId: string, config: AgentConfig): string[] {
	const agent = getNotificationAgent(providerId);
	if (!agent) return [];
	const errors: string[] = [];
	for (const field of agent.fields) {
		const value = config[field.key];
		if (field.type !== 'url' || typeof value !== 'string' || !value) continue;
		if (!/^https?:\/\/[^\s/]+/i.test(value)) {
			errors.push(`${field.key} must be an http(s) URL`);
		}
	}
	return errors;
}

function assertValidConfig(providerId: string, config: AgentConfig): void {
	const missing = missingRequiredFields(providerId, config);
	if (missing.length > 0) {
		throw new NotificationConnectionError(`Missing required fields: ${missing.join(', ')}`);
	}
	const invalid = invalidFieldErrors(providerId, config);
	if (invalid.length > 0) {
		throw new NotificationConnectionError(invalid.join('; '));
	}
}

function toPublic(
	row: typeof notificationConnections.$inferSelect,
	config: AgentConfig
): NotificationConnectionPublic {
	const agent = getNotificationAgent(row.provider);
	const configuredSecrets: string[] = [];
	const redacted: AgentConfig = { ...config };
	for (const field of agent?.fields ?? []) {
		if (!field.secret) continue;
		if (redacted[field.key]) configuredSecrets.push(field.key);
		redacted[field.key] = '';
	}
	return {
		id: row.id,
		name: row.name,
		provider: row.provider,
		enabled: row.enabled,
		events: Array.isArray(row.events) ? (row.events as string[]) : [],
		config: redacted,
		configuredSecrets,
		consecutiveFailures: row.consecutiveFailures,
		disabledUntil: row.disabledUntil,
		lastSuccessAt: row.lastSuccessAt,
		lastAttemptAt: row.lastAttemptAt,
		lastError: row.lastError,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt
	};
}

/**
 * Every read and write is confined to one owner: the instance by default, or
 * the user whose id is given. The two never see each other's connections.
 */
export class NotificationConnectionStore {
	constructor(private readonly userId: string | null = null) {}

	private get owned() {
		return this.userId === null
			? isNull(notificationConnections.userId)
			: eq(notificationConnections.userId, this.userId);
	}

	private get allowedEvents(): readonly string[] {
		return this.userId === null
			? SUBSCRIBABLE_EVENTS
			: [...PERSONAL_EVENTS, ...PERSONAL_ADMIN_EVENTS];
	}

	private assertProviderAllowed(providerId: string): void {
		if (this.userId !== null && !getNotificationAgent(providerId)?.personal) {
			throw new NotificationConnectionError('That provider can only be set up by an admin');
		}
	}

	async list(): Promise<NotificationConnectionPublic[]> {
		const rows = await db
			.select()
			.from(notificationConnections)
			.where(this.owned)
			.orderBy(asc(notificationConnections.name));
		return rows.map((row) => toPublic(row, decryptConfig(row.id, row.config)));
	}

	async listEnabledRecords(): Promise<NotificationConnectionRecord[]> {
		return this.enabledRecords(this.owned);
	}

	/** Personal connections of the people an event concerns. */
	async listEnabledRecordsOf(userIds: string[]): Promise<NotificationConnectionRecord[]> {
		if (userIds.length === 0) return [];
		return this.enabledRecords(inArray(notificationConnections.userId, userIds));
	}

	private async enabledRecords(
		where: ReturnType<typeof eq>
	): Promise<NotificationConnectionRecord[]> {
		const rows = await db
			.select()
			.from(notificationConnections)
			.where(and(eq(notificationConnections.enabled, true), where))
			.orderBy(asc(notificationConnections.name));
		return rows.map(toRecord);
	}

	/**
	 * What a personal connection may reach: public addresses, plus the servers
	 * the instance itself notifies. A self-hosted ntfy is on the local network,
	 * and an admin using it is what tells it apart from any other host there.
	 */
	async personalNetworkPolicy(): Promise<AgentNetworkPolicy> {
		const instance = await new NotificationConnectionStore().allRecords();
		const allowedOrigins = instance.flatMap(({ provider, config }) =>
			(getNotificationAgent(provider)?.fields ?? [])
				.filter((field) => field.type === 'url')
				.flatMap((field) => URL.parse(String(config[field.key] ?? ''))?.origin ?? [])
		);
		return { allowedOrigins };
	}

	private async allRecords(): Promise<NotificationConnectionRecord[]> {
		return (await db.select().from(notificationConnections).where(this.owned)).map(toRecord);
	}

	async get(id: string): Promise<NotificationConnectionPublic | null> {
		const [row] = await db
			.select()
			.from(notificationConnections)
			.where(and(eq(notificationConnections.id, id), this.owned))
			.limit(1);
		return row ? toPublic(row, decryptConfig(row.id, row.config)) : null;
	}

	async getRecord(id: string): Promise<NotificationConnectionRecord | null> {
		const [row] = await db
			.select()
			.from(notificationConnections)
			.where(and(eq(notificationConnections.id, id), this.owned))
			.limit(1);
		return row ? toRecord(row) : null;
	}

	async create(input: NotificationConnectionInput): Promise<NotificationConnectionPublic> {
		this.assertProviderAllowed(input.provider);
		const id = randomUUID();
		const now = new Date().toISOString();
		const config = sanitizeConfig(input.provider, input.config);
		assertValidConfig(input.provider, config);
		if (this.userId !== null && (await this.list()).length >= MAX_PERSONAL_CONNECTIONS) {
			throw new NotificationConnectionError(
				`You can have at most ${MAX_PERSONAL_CONNECTIONS} connections`
			);
		}
		const [row] = await db
			.insert(notificationConnections)
			.values({
				id,
				userId: this.userId,
				name: input.name.trim() || defaultName(input.provider),
				provider: input.provider,
				enabled: input.enabled ?? true,
				events: sanitizeEvents(input.events, this.allowedEvents),
				config: encryptConfig(id, config),
				createdAt: now,
				updatedAt: now
			})
			.returning();
		return toPublic(row, config);
	}

	async update(
		id: string,
		input: Partial<NotificationConnectionInput>
	): Promise<NotificationConnectionPublic | null> {
		const [existing] = await db
			.select()
			.from(notificationConnections)
			.where(and(eq(notificationConnections.id, id), this.owned))
			.limit(1);
		if (!existing) return null;

		const provider = input.provider ?? existing.provider;
		this.assertProviderAllowed(provider);
		const existingConfig = decryptConfig(existing.id, existing.config);
		const incoming = sanitizeConfig(provider, { ...existingConfig, ...(input.config ?? {}) });
		const config = preserveSecrets(provider, incoming, existingConfig);
		assertValidConfig(provider, config);

		const [row] = await db
			.update(notificationConnections)
			.set({
				name: input.name?.trim() || existing.name,
				provider,
				enabled: input.enabled ?? existing.enabled,
				events: input.events
					? sanitizeEvents(input.events, this.allowedEvents)
					: (existing.events as string[]),
				config: encryptConfig(id, config),
				updatedAt: new Date().toISOString()
			})
			.where(eq(notificationConnections.id, id))
			.returning();
		return toPublic(row, config);
	}

	/**
	 * Resolves a *draft* config for a pre-save test: sanitised, with stored
	 * secrets filled in when the admin is editing an existing connection
	 * (the form never round-trips them), and validated the same way a save is.
	 */
	async prepareDraftConfig(
		providerId: string,
		config: AgentConfig,
		connectionId?: string
	): Promise<AgentConfig> {
		this.assertProviderAllowed(providerId);
		const existing = connectionId ? await this.getRecord(connectionId) : null;
		const existingConfig = existing?.config ?? {};
		const merged = sanitizeConfig(providerId, { ...existingConfig, ...config });
		const resolved = preserveSecrets(providerId, merged, existingConfig);
		assertValidConfig(providerId, resolved);
		return resolved;
	}

	async delete(id: string): Promise<boolean> {
		const result = await db
			.delete(notificationConnections)
			.where(and(eq(notificationConnections.id, id), this.owned));
		return result.changes > 0;
	}

	/** One logged attempt, for retry. */
	async getDelivery(id: string): Promise<NotificationDeliveryRecord | null> {
		return getDelivery(id);
	}

	/** Resets backoff and clears the error after a successful manual test. */
	async recordSuccess(id: string): Promise<void> {
		const now = new Date().toISOString();
		await db
			.update(notificationConnections)
			.set({
				consecutiveFailures: 0,
				disabledUntil: null,
				lastError: null,
				lastSuccessAt: now,
				lastAttemptAt: now
			})
			.where(eq(notificationConnections.id, id));
	}

	async recordFailure(id: string, error: string, disabledUntil: string | null): Promise<void> {
		const now = new Date().toISOString();
		await db
			.update(notificationConnections)
			.set({
				consecutiveFailures: sql`${notificationConnections.consecutiveFailures} + 1`,
				disabledUntil,
				lastError: error.slice(0, 500),
				lastAttemptAt: now
			})
			.where(eq(notificationConnections.id, id));
	}
}

export class NotificationConnectionError extends Error {}

function toRecord(row: typeof notificationConnections.$inferSelect): NotificationConnectionRecord {
	const config = decryptConfig(row.id, row.config);
	return { ...toPublic(row, config), config, userId: row.userId };
}

function defaultName(providerId: string): string {
	return getNotificationAgent(providerId)?.label ?? providerId;
}

/** Delivery log reads live with the store: same table family, same lifecycle. */
const DELIVERY_SELECTION = {
	id: notificationDeliveries.id,
	connectionId: notificationDeliveries.connectionId,
	event: notificationDeliveries.event,
	ok: notificationDeliveries.ok,
	statusCode: notificationDeliveries.statusCode,
	error: notificationDeliveries.error,
	durationMs: notificationDeliveries.durationMs,
	message: notificationDeliveries.message,
	createdAt: notificationDeliveries.createdAt,
	connectionName: notificationConnections.name,
	connectionProvider: notificationConnections.provider
};

function parseMessage(raw: string | null): RenderedNotification | null {
	if (!raw) return null;
	try {
		const parsed = JSON.parse(raw);
		return parsed && typeof parsed === 'object' ? (parsed as RenderedNotification) : null;
	} catch {
		return null;
	}
}

/** The admin's log: what users send themselves is not listed there. */
export async function listRecentDeliveries(
	limit = 50,
	connectionId?: string
): Promise<NotificationDeliveryRecord[]> {
	const rows = await db
		.select(DELIVERY_SELECTION)
		.from(notificationDeliveries)
		.leftJoin(
			notificationConnections,
			eq(notificationDeliveries.connectionId, notificationConnections.id)
		)
		.where(
			and(
				isNull(notificationConnections.userId),
				connectionId ? eq(notificationDeliveries.connectionId, connectionId) : undefined
			)
		)
		.orderBy(desc(notificationDeliveries.createdAt))
		.limit(Math.min(Math.max(limit, 1), 200));
	return rows.map((row) => ({ ...row, message: parseMessage(row.message) }));
}

/** One logged attempt, resolved to its connection - the retry entry point. */
export async function getDelivery(id: string): Promise<NotificationDeliveryRecord | null> {
	const [row] = await db
		.select(DELIVERY_SELECTION)
		.from(notificationDeliveries)
		.leftJoin(
			notificationConnections,
			eq(notificationDeliveries.connectionId, notificationConnections.id)
		)
		.where(eq(notificationDeliveries.id, id))
		.limit(1);
	return row ? { ...row, message: parseMessage(row.message) } : null;
}

export async function pruneDeliveries(olderThanDays = 14): Promise<number> {
	const cutoff = new Date(Date.now() - olderThanDays * 86_400_000).toISOString();
	const removed = await db
		.delete(notificationDeliveries)
		.where(and(lt(notificationDeliveries.createdAt, cutoff)))
		.returning({ id: notificationDeliveries.id });
	return removed.length;
}
