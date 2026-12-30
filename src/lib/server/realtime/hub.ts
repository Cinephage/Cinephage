/** In-memory registry of live SSE connections. No SvelteKit imports so tests can use it directly. */

export type HubSend = (event: string, data: unknown) => void;

export interface HubConnection {
	id: string;
	userId: string;
	deviceId: string;
	createdAt: number;
	send: HubSend;
}

export interface HubOptions {
	now?: () => number;
}

export interface HubRegisterInput {
	userId: string;
	deviceId: string;
	send: HubSend;
}

export interface HubRegistration {
	id: string;
	close: () => void;
}

/** Data can be a value shared by every connection, or built per connection (e.g. current flag). */
export type HubEventData = unknown | ((connection: HubConnection) => unknown);

export interface RealtimeHub {
	register(input: HubRegisterInput): HubRegistration;
	remove(id: string): void;
	sendToUser(userId: string, event: string, data: HubEventData): number;
	sendToDevice(deviceId: string, event: string, data: HubEventData): number;
	isOnline(deviceId: string): boolean;
	connectionStartedAt(deviceId: string): number | null;
	onlineDeviceIds(): string[];
	closeDevice(deviceId: string): number;
	connectionsForUser(userId: string): HubConnection[];
	size(): number;
	reset(): void;
}

export function createHub(options: HubOptions = {}): RealtimeHub {
	const now = options.now ?? (() => Date.now());
	const connections = new Map<string, HubConnection>();
	let nextId = 0;

	const remove = (id: string) => {
		connections.delete(id);
	};

	const deliver = (connection: HubConnection, event: string, data: HubEventData) => {
		try {
			const payload =
				typeof data === 'function'
					? (data as (connection: HubConnection) => unknown)(connection)
					: data;
			connection.send(event, payload);
		} catch {
			remove(connection.id);
		}
	};

	const register = ({ userId, deviceId, send }: HubRegisterInput): HubRegistration => {
		const id = `hub-${++nextId}`;
		connections.set(id, { id, userId, deviceId, createdAt: now(), send });
		let closed = false;
		return {
			id,
			close: () => {
				if (closed) return;
				closed = true;
				remove(id);
			}
		};
	};

	const sendToUser = (userId: string, event: string, data: HubEventData): number => {
		const matches = [...connections.values()].filter((connection) => connection.userId === userId);
		for (const connection of matches) {
			deliver(connection, event, data);
		}
		return matches.length;
	};

	const sendToDevice = (deviceId: string, event: string, data: HubEventData): number => {
		const matches = [...connections.values()].filter(
			(connection) => connection.deviceId === deviceId
		);
		for (const connection of matches) {
			deliver(connection, event, data);
		}
		return matches.length;
	};

	const isOnline = (deviceId: string): boolean => {
		for (const connection of connections.values()) {
			if (connection.deviceId === deviceId) return true;
		}
		return false;
	};

	const connectionStartedAt = (deviceId: string): number | null => {
		let newest: number | null = null;
		for (const connection of connections.values()) {
			if (connection.deviceId !== deviceId) continue;
			if (newest === null || connection.createdAt > newest) newest = connection.createdAt;
		}
		return newest;
	};

	const onlineDeviceIds = (): string[] => {
		const ids = new Set<string>();
		for (const connection of connections.values()) {
			ids.add(connection.deviceId);
		}
		return [...ids];
	};

	const closeDevice = (deviceId: string): number => {
		const ids = [...connections.values()]
			.filter((connection) => connection.deviceId === deviceId)
			.map((connection) => connection.id);
		for (const id of ids) {
			remove(id);
		}
		return ids.length;
	};

	const connectionsForUser = (userId: string): HubConnection[] =>
		[...connections.values()].filter((connection) => connection.userId === userId);

	const reset = () => {
		connections.clear();
	};

	return {
		register,
		remove,
		sendToUser,
		sendToDevice,
		isOnline,
		connectionStartedAt,
		onlineDeviceIds,
		closeDevice,
		connectionsForUser,
		size: () => connections.size,
		reset
	};
}

/** Module singleton shared by every route in the process. */
export const hub = createHub();
