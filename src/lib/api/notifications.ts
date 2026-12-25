import { apiDelete, apiGet, apiPatch, apiPost, apiPut } from './client.js';

export type NotificationConnectionConfig = Record<string, unknown>;

export interface NotificationConnection {
	id: string;
	name: string;
	provider: string;
	enabled: boolean;
	events: string[];
	config: NotificationConnectionConfig;
	/** Secret fields that already hold a stored value; values are never returned. */
	configuredSecrets: string[];
	consecutiveFailures: number;
	disabledUntil: string | null;
	lastSuccessAt: string | null;
	lastAttemptAt: string | null;
	lastError: string | null;
	createdAt: string;
	updatedAt: string;
}

export interface NotificationProviderField {
	key: string;
	labelKey: string;
	type: 'text' | 'password' | 'url' | 'select' | 'number' | 'boolean';
	required?: boolean;
	placeholder?: string;
	helpKey?: string;
	options?: Array<{ value: string; labelKey: string }>;
	default?: string | number | boolean;
	secret?: boolean;
	/** Only shown while this other field has a value. */
	showWhenSet?: string;
}

export interface NotificationProvider {
	id: string;
	label: string;
	fields: NotificationProviderField[];
}

export interface NotificationDelivery {
	id: string;
	connectionId: string;
	connectionName?: string | null;
	connectionProvider?: string | null;
	event: string;
	ok: boolean;
	statusCode: number | null;
	error: string | null;
	durationMs: number | null;
	/** The rendered message, kept server-side for retry and inspection. */
	message?: unknown;
	createdAt: string;
}

export interface NotificationTestResult {
	ok: boolean;
	status?: number;
	error?: string;
}

interface NotificationConnectionBody {
	name: string;
	provider: string;
	enabled?: boolean;
	events?: string[];
	config?: NotificationConnectionConfig;
}

/** The same calls exist for the instance's connections and for one's own. */
function notificationConnectionApi(base: string) {
	return {
		create: (body: NotificationConnectionBody) =>
			apiPost<{ connection: NotificationConnection }>(`${base}/connections`, body),
		update: (id: string, body: Partial<NotificationConnectionBody>) =>
			apiPatch<{ connection: NotificationConnection }>(`${base}/connections/${id}`, body),
		remove: (id: string) => apiDelete<{ success: boolean }>(`${base}/connections/${id}`),
		test: (id: string) => apiPost<NotificationTestResult>(`${base}/connections/${id}/test`),
		/** Tests a draft config (optionally an existing connection, for its stored secrets). */
		testDraft: (body: {
			provider: string;
			connectionId?: string;
			config?: NotificationConnectionConfig;
		}) => apiPost<NotificationTestResult>(`${base}/test`, body)
	};
}
export type NotificationConnectionApi = ReturnType<typeof notificationConnectionApi>;

export const instanceNotifications = notificationConnectionApi('/api/notifications');
export const personalNotifications = notificationConnectionApi('/api/user/notifications');

export async function listPersonalNotifications() {
	return apiGet<{
		connections: NotificationConnection[];
		providers: NotificationProvider[];
		events: string[];
	}>('/api/user/notifications/connections');
}

export async function listNotificationDeliveries(limit = 25, connectionId?: string) {
	return apiGet<{ deliveries: NotificationDelivery[] }>('/api/notifications/deliveries', {
		limit: String(limit),
		...(connectionId ? { connectionId } : {})
	});
}

export async function retryNotificationDelivery(id: string) {
	return apiPost<NotificationTestResult>(`/api/notifications/deliveries/${id}/retry`);
}

export interface NotificationSettings {
	/** Root folder free-space threshold in GB; 0 turns the low disk check off. */
	lowDiskThresholdGb: number;
}

export async function getNotificationSettings() {
	return apiGet<NotificationSettings>('/api/notifications/settings');
}

export async function updateNotificationSettings(body: NotificationSettings) {
	return apiPut<NotificationSettings>('/api/notifications/settings', body);
}
