<script lang="ts">
	import { fromAction } from 'svelte/attachments';
	import * as m from '#lib/paraglide/messages.js';
	import {
		Bell,
		CheckCheck,
		Clock,
		CheckCircle2,
		XCircle,
		TimerOff,
		PackageCheck,
		Inbox,
		Flag,
		Trash2,
		ListChecks
	} from '@lucide/svelte';
	import type { RequestNotification } from '#lib/api/requests.js';
	import { notifications } from '#lib/stores/notifications.svelte.js';
	import { formatDisplayDateShort } from '#lib/utils/format.js';
	import { afterNavigate, goto } from '$app/navigation';
	import { page } from '$app/state';
	import { resolvePath } from '#lib/utils/routing.js';
	import { dismissable } from '#lib/actions/dismissable.js';

	let open = $state(false);

	/** Where an item is dealt with; problem reports are a tab of the requests page. */
	function targetOf(event: string) {
		if (event === 'watchlist_changed') {
			return { route: '/profile', view: null, query: '' };
		}
		if (event === 'cleanup_scheduled') {
			return { route: '/settings/library/cleanup', view: null, query: '' };
		}
		return event.startsWith('report_')
			? { route: '/requests', view: 'reports', query: '?view=reports' }
			: { route: '/requests', view: null, query: '' };
	}

	// On the page an item leads to, it has nowhere to go.
	function isHere(event: string): boolean {
		const { route, view } = targetOf(event);
		if (page.route.id !== route) return false;
		return route !== '/requests' || page.url.searchParams.get('view') === view;
	}

	function openNotification(notification: RequestNotification) {
		void notifications.markOne(notification);
		if (isHere(notification.event)) return;
		close();
		const { route, query } = targetOf(notification.event);
		void goto(resolvePath(`${route}${query}`));
	}

	const UNREAD_PREVIEW_LIMIT = 8;

	const eventVisual = (event: string): { icon: typeof Clock; cls: string } => {
		switch (event) {
			case 'request_pending':
				return { icon: Clock, cls: 'bg-warning/15 text-warning' };
			case 'request_approved':
			case 'request_approved_auto':
				return { icon: CheckCircle2, cls: 'bg-info/15 text-info' };
			case 'request_declined':
				return { icon: XCircle, cls: 'bg-base-content/5 text-base-content/50' };
			case 'request_expired':
				return { icon: TimerOff, cls: 'bg-base-content/5 text-base-content/50' };
			case 'request_failed':
				return { icon: XCircle, cls: 'bg-error/15 text-error' };
			case 'request_fulfilled':
				return { icon: PackageCheck, cls: 'bg-success/15 text-success' };
			case 'report_opened':
				return { icon: Flag, cls: 'bg-warning/15 text-warning' };
			case 'report_resolved':
				return { icon: CheckCircle2, cls: 'bg-success/15 text-success' };
			case 'report_dismissed':
				return { icon: XCircle, cls: 'bg-base-content/5 text-base-content/50' };
			case 'cleanup_scheduled':
				return { icon: Trash2, cls: 'bg-warning/15 text-warning' };
			case 'watchlist_changed':
				return { icon: ListChecks, cls: 'bg-info/15 text-info' };
			default:
				return { icon: Bell, cls: 'bg-base-content/5 text-base-content/50' };
		}
	};

	function eventText(notification: RequestNotification): string {
		switch (notification.event) {
			case 'request_pending':
				return m.requests_notifPending();
			case 'request_approved':
				return m.requests_notifApproved();
			case 'request_approved_auto':
				return m.requests_notifApprovedAuto();
			case 'request_declined':
				return m.requests_notifDeclined();
			case 'request_expired':
				return m.requests_notifExpired();
			case 'request_failed':
				return m.requests_notifFailed();
			case 'request_fulfilled':
				return m.requests_notifFulfilled();
			case 'report_opened':
				return m.problems_notifOpened();
			case 'report_resolved':
				return m.problems_notifResolved();
			case 'report_dismissed':
				return m.problems_notifDismissed();
			case 'cleanup_scheduled':
				return m.cleanup_notifScheduled();
			case 'watchlist_changed':
				return m.watchlists_notifAdminChanged();
			default:
				return notification.event;
		}
	}

	function toggle() {
		open = !open;
		if (open) void notifications.refresh();
	}

	function close() {
		open = false;
	}

	afterNavigate(close);
</script>

<div class="relative">
	<button
		type="button"
		class="btn btn-ghost btn-sm"
		aria-label={m.requests_notifTitle()}
		onclick={toggle}
	>
		<div class="indicator">
			<Bell class="h-4.5 w-4.5" />
			{#if notifications.unread > 0}
				<span
					class="indicator-item badge h-4 min-h-4 border-none bg-error px-1 text-[10px] font-bold text-error-content"
				>
					{notifications.unread > 9 ? '9+' : notifications.unread}
				</span>
			{/if}
		</div>
	</button>

	{#if open}
		<!-- The bell sits outside this node: a tap on it closes the panel and the
		     swallowed click keeps toggle() from opening it again. -->
		<div
			{@attach fromAction(dismissable, () => ({ onDismiss: close, outside: true }))}
			class="absolute top-11 right-0 z-60 w-85 overflow-hidden rounded-xl border border-base-content/10 bg-base-100 shadow-xl"
		>
			<div class="flex items-center justify-between border-b border-base-content/10 px-4 py-2.5">
				<span class="text-sm font-semibold">{m.requests_notifTitle()}</span>
				<div class="flex items-center gap-1">
					{#if notifications.unread > 0}
						<button
							type="button"
							class="btn gap-1 btn-ghost text-base-content/60 btn-xs"
							onclick={() => notifications.markAll()}
						>
							<CheckCheck class="h-3.5 w-3.5" />
							{m.requests_notifMarkAllRead()}
						</button>
					{/if}
					{#if notifications.feed.length > 0}
						<button
							type="button"
							class="btn gap-1 btn-ghost text-base-content/60 btn-xs"
							onclick={() => notifications.clear()}
						>
							<Trash2 class="h-3.5 w-3.5" />
							{m.requests_notifClear()}
						</button>
					{/if}
				</div>
			</div>

			<div class="max-h-96 overflow-y-auto">
				{#if notifications.feed.length === 0}
					<div class="flex flex-col items-center gap-2 py-10 text-center">
						<Inbox class="h-8 w-8 text-base-content/20" />
						<p class="text-sm text-base-content/50">{m.requests_notifEmpty()}</p>
					</div>
				{:else}
					{#each notifications.feed.slice(0, UNREAD_PREVIEW_LIMIT * 3) as notification (notification.id)}
						{const visual = $derived(eventVisual(notification.event))}
						{const Icon = $derived(visual.icon)}
						<button
							type="button"
							class="flex w-full items-start gap-3 border-b border-base-content/5 px-4 py-2.5 text-left transition-colors last:border-0 {isHere(
								notification.event
							)
								? 'cursor-default'
								: 'cursor-pointer hover:bg-base-content/4'} {notification.readAt
								? ''
								: 'bg-primary/10'}"
							aria-disabled={isHere(notification.event)}
							onclick={() => openNotification(notification)}
						>
							<span
								class="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full {visual.cls}"
							>
								<Icon class="h-3.5 w-3.5" />
							</span>
							<span class="min-w-0 flex-1">
								<span
									class="block truncate text-sm {notification.readAt
										? 'text-base-content/60'
										: 'font-semibold'}"
								>
									{String(notification.payload?.title ?? '')}
								</span>
								<span class="block text-xs text-base-content/60">{eventText(notification)}</span>
								{#if notification.payload?.reason}
									<span class="block truncate text-xs text-base-content/40">
										{String(notification.payload.reason)}
									</span>
								{/if}
							</span>
							<span class="shrink-0 pt-0.5 text-xs text-base-content/40">
								{formatDisplayDateShort(notification.createdAt)}
							</span>
							<!-- One dot per item the badge counts. -->
							<span
								class="mt-1.5 h-2 w-2 shrink-0 rounded-full {notification.readAt ? '' : 'bg-error'}"
								aria-hidden="true"
							></span>
						</button>
					{/each}
				{/if}
			</div>
		</div>
	{/if}
</div>
