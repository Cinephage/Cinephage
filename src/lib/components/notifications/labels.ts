import * as m from '#lib/paraglide/messages.js';
import type { NotificationConnection } from '#lib/api/notifications.js';

/**
 * Provider descriptors carry paraglide message *keys*; this map is the one
 * place that turns them into text. A new provider field adds its key here.
 */
const MESSAGES: Record<string, () => string> = {
	notifications_field_webhookUrl: m.notifications_field_webhookUrl,
	notifications_field_method: m.notifications_field_method,
	notifications_field_authorization: m.notifications_field_authorization,
	notifications_help_authorization: m.notifications_help_authorization,
	notifications_option_post: m.notifications_option_post,
	notifications_option_put: m.notifications_option_put,
	notifications_field_discordWebhook: m.notifications_field_discordWebhook,
	notifications_help_discordWebhook: m.notifications_help_discordWebhook,
	notifications_field_discordUsername: m.notifications_field_discordUsername,
	notifications_field_pushoverToken: m.notifications_field_pushoverToken,
	notifications_help_pushoverToken: m.notifications_help_pushoverToken,
	notifications_field_pushoverUser: m.notifications_field_pushoverUser,
	notifications_help_pushoverUser: m.notifications_help_pushoverUser,
	notifications_field_pushoverPriority: m.notifications_field_pushoverPriority,
	notifications_field_pushoverSound: m.notifications_field_pushoverSound,
	notifications_help_pushoverSound: m.notifications_help_pushoverSound,
	notifications_option_prioritySilent: m.notifications_option_prioritySilent,
	notifications_option_priorityQuiet: m.notifications_option_priorityQuiet,
	notifications_option_priorityNormal: m.notifications_option_priorityNormal,
	notifications_option_priorityHigh: m.notifications_option_priorityHigh,
	notifications_field_ntfyServer: m.notifications_field_ntfyServer,
	notifications_help_ntfyServer: m.notifications_help_ntfyServer,
	notifications_field_ntfyTopic: m.notifications_field_ntfyTopic,
	notifications_help_ntfyTopic: m.notifications_help_ntfyTopic,
	notifications_field_ntfyToken: m.notifications_field_ntfyToken,
	notifications_help_ntfyToken: m.notifications_help_ntfyToken,
	notifications_field_ntfyPriority: m.notifications_field_ntfyPriority,
	notifications_option_priorityMin: m.notifications_option_priorityMin,
	notifications_option_priorityLow: m.notifications_option_priorityLow,
	notifications_option_priorityMax: m.notifications_option_priorityMax,
	notifications_field_telegramToken: m.notifications_field_telegramToken,
	notifications_help_telegramToken: m.notifications_help_telegramToken,
	notifications_field_telegramChatId: m.notifications_field_telegramChatId,
	notifications_help_telegramChatId: m.notifications_help_telegramChatId,
	notifications_field_telegramTopic: m.notifications_field_telegramTopic,
	notifications_help_telegramTopic: m.notifications_help_telegramTopic,
	notifications_field_gotifyServer: m.notifications_field_gotifyServer,
	notifications_help_gotifyServer: m.notifications_help_gotifyServer,
	notifications_field_gotifyToken: m.notifications_field_gotifyToken,
	notifications_help_gotifyToken: m.notifications_help_gotifyToken,
	notifications_field_gotifyPriority: m.notifications_field_gotifyPriority,
	notifications_field_notiflyApiKey: m.notifications_field_notiflyApiKey,
	notifications_help_notiflyApiKey: m.notifications_help_notiflyApiKey,
	notifications_field_notiflyWorkflow: m.notifications_field_notiflyWorkflow,
	notifications_help_notiflyWorkflow: m.notifications_help_notiflyWorkflow,
	notifications_field_notiflySubscriber: m.notifications_field_notiflySubscriber,
	notifications_help_notiflySubscriber: m.notifications_help_notiflySubscriber,
	notifications_field_smtpHost: m.notifications_field_smtpHost,
	notifications_help_smtpHost: m.notifications_help_smtpHost,
	notifications_field_smtpPort: m.notifications_field_smtpPort,
	notifications_help_smtpPort: m.notifications_help_smtpPort,
	notifications_help_smtpSecurity: m.notifications_help_smtpSecurity,
	notifications_field_smtpSecurity: m.notifications_field_smtpSecurity,
	notifications_option_smtpStarttls: m.notifications_option_smtpStarttls,
	notifications_option_smtpTls: m.notifications_option_smtpTls,
	notifications_option_smtpNone: m.notifications_option_smtpNone,
	notifications_field_smtpUsername: m.notifications_field_smtpUsername,
	notifications_help_smtpUsername: m.notifications_help_smtpUsername,
	notifications_field_smtpPassword: m.notifications_field_smtpPassword,
	notifications_field_smtpFrom: m.notifications_field_smtpFrom,
	notifications_help_smtpFrom: m.notifications_help_smtpFrom,
	notifications_field_smtpTo: m.notifications_field_smtpTo,
	notifications_help_smtpTo: m.notifications_help_smtpTo,
	notifications_field_smtpAllowInvalidCerts: m.notifications_field_smtpAllowInvalidCerts,
	notifications_help_secretBlankKeeps: m.notifications_help_secretBlankKeeps,
	notifications_event_grab: m.notifications_event_grab,
	notifications_event_import: m.notifications_event_import,
	notifications_event_upgrade: m.notifications_event_upgrade,
	notifications_event_request_pending: m.notifications_event_request_pending,
	notifications_event_request_approved: m.notifications_event_request_approved,
	notifications_event_request_declined: m.notifications_event_request_declined,
	notifications_event_request_available: m.notifications_event_request_available,
	notifications_event_request_failed: m.notifications_event_request_failed,
	notifications_event_request_expired: m.notifications_event_request_expired,
	notifications_event_report_opened: m.notifications_event_report_opened,
	notifications_event_report_closed: m.notifications_event_report_closed,
	notifications_event_task_failed: m.notifications_event_task_failed,
	notifications_event_download_failed: m.notifications_event_download_failed,
	notifications_event_health_issue: m.notifications_event_health_issue,
	notifications_event_low_disk_space: m.notifications_event_low_disk_space,
	notifications_event_cleanup_scheduled: m.notifications_event_cleanup_scheduled,
	notifications_event_cleanup_deleted: m.notifications_event_cleanup_deleted
};

export function msg(key: string, fallback = ''): string {
	return MESSAGES[key]?.() ?? fallback;
}

export function eventLabel(event: string): string {
	return msg(`notifications_event_${event}`, event);
}

export function statusOf(connection: NotificationConnection): {
	label: string;
	cls: string;
	detail: string | null;
} {
	if (!connection.enabled) {
		return { label: m.notifications_statusDisabled(), cls: 'badge-ghost', detail: null };
	}
	if (connection.disabledUntil && Date.parse(connection.disabledUntil) > Date.now()) {
		return {
			label: m.notifications_statusBackoff(),
			cls: 'badge-warning',
			detail: m.notifications_backoffUntil({ time: formatTime(connection.disabledUntil) })
		};
	}
	if (connection.consecutiveFailures > 0) {
		return {
			label: m.notifications_statusFailing(),
			cls: 'badge-error',
			detail: connection.lastError
		};
	}
	if (connection.lastSuccessAt) {
		return {
			label: m.notifications_statusHealthy(),
			cls: 'badge-success',
			detail: m.notifications_lastSuccess({ time: formatTime(connection.lastSuccessAt) })
		};
	}
	return { label: m.notifications_statusNever(), cls: 'badge-ghost', detail: null };
}

export function formatTime(value: string | null): string {
	if (!value) return '-';
	const date = new Date(value);
	return Number.isNaN(date.getTime()) ? '-' : date.toLocaleString();
}
