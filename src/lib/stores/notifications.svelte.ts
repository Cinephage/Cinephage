/**
 * Request-notification feed store.
 *
 * Previously each `NotificationBell` instance owned its own refresh/SSE
 * lifecycle, gated by an `enabled` prop so only the header matching the
 * current breakpoint kept a stream open (since both mobile and desktop
 * headers always mounted, CSS-toggled). Now that the bell renders inline in
 * many page headers (desktop) and once in the mobile header, lifting the
 * feed here means every instance just reads shared state - no risk of
 * opening a duplicate SSE connection per mount.
 *
 * The root layout owns the single `createSSE('/api/requests/stream', ...)`
 * connection (createSSE requires component lifecycle) and calls `refresh()`
 * on the `requests:refresh` event; this store only holds the resulting state.
 */

import {
	clearNotifications,
	listNotifications,
	markNotificationsRead,
	type RequestNotification
} from '#lib/api/requests.js';

class NotificationsStore {
	private state = $state({
		unread: 0,
		feed: [] as RequestNotification[]
	});

	get unread() {
		return this.state.unread;
	}

	get feed() {
		return this.state.feed;
	}

	async refresh() {
		try {
			const data = await listNotifications({ take: 20 });
			this.state.feed = data.notifications ?? [];
			this.state.unread = data.unreadCount ?? 0;
		} catch {
			// Feed is non-critical; keep the last known state.
		}
	}

	async markAll() {
		try {
			await markNotificationsRead();
			await this.refresh();
		} catch {
			// non-fatal
		}
	}

	async clear() {
		try {
			await clearNotifications();
			await this.refresh();
		} catch {
			// non-fatal
		}
	}

	async markOne(notification: RequestNotification) {
		if (notification.readAt) return;
		try {
			await markNotificationsRead([notification.id]);
			await this.refresh();
		} catch {
			// non-fatal
		}
	}
}

export const notifications = new NotificationsStore();
