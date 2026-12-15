/**
 * Toast notification store using Svelte 5 runes
 *
 * This store is client-side only. Toasts are UI notifications
 * that only make sense in the browser context.
 */

import { browser } from '$app/env';

// Generate unique ID with fallback for environments without crypto.randomUUID
function generateId(): string {
	if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
		return crypto.randomUUID();
	}
	// Fallback: timestamp + random string
	return `${Date.now()}-${Math.random().toString(36).substring(2, 11)}`;
}

export type ToastType = 'success' | 'error' | 'warning' | 'info';

export interface Toast {
	id: string;
	type: ToastType;
	message: string;
	description?: string;
	duration?: number;
	action?: {
		label: string;
		href?: string;
		onClick?: () => void;
	};
}

interface ToastState {
	toasts: Toast[];
}

function createToastStore() {
	const state = $state<ToastState>({ toasts: [] });

	// Auto-dismiss timers, kept outside reactive state. `remaining` is what is
	// left of the duration while the toast is paused (hovered or focused).
	// eslint-disable-next-line svelte/prefer-svelte-reactivity -- bookkeeping only, never rendered
	const timers = new Map<
		string,
		{ handle: ReturnType<typeof setTimeout> | null; startedAt: number; remaining: number }
	>();

	function startTimer(id: string, ms: number) {
		timers.set(id, {
			handle: setTimeout(() => dismiss(id), ms),
			startedAt: Date.now(),
			remaining: ms
		});
	}

	/** Stop the auto-dismiss countdown, e.g. while the pointer is over the toast. */
	function pause(id: string) {
		const timer = timers.get(id);
		if (!timer || timer.handle === null) return;
		clearTimeout(timer.handle);
		timer.handle = null;
		timer.remaining = Math.max(0, timer.remaining - (Date.now() - timer.startedAt));
	}

	/** Resume a paused countdown, leaving at least a short moment to react. */
	function resume(id: string) {
		const timer = timers.get(id);
		if (!timer || timer.handle !== null) return;
		startTimer(id, Math.max(timer.remaining, 1500));
	}

	function add(toast: Omit<Toast, 'id'>): string {
		// Toasts only work in the browser
		if (!browser) {
			return '';
		}

		const id = generateId();
		const newToast: Toast = { ...toast, id };

		state.toasts = [...state.toasts, newToast];

		// Auto-dismiss after duration (default 5 seconds)
		const duration = toast.duration ?? 5000;
		if (duration > 0) {
			startTimer(id, duration);
		}

		return id;
	}

	function dismiss(id: string) {
		const timer = timers.get(id);
		if (timer?.handle) clearTimeout(timer.handle);
		timers.delete(id);
		state.toasts = state.toasts.filter((t) => t.id !== id);
	}

	function clear() {
		for (const timer of timers.values()) {
			if (timer.handle) clearTimeout(timer.handle);
		}
		timers.clear();
		state.toasts = [];
	}

	// Convenience methods
	function success(message: string, options?: Partial<Omit<Toast, 'id' | 'type' | 'message'>>) {
		return add({ type: 'success', message, ...options });
	}

	function error(message: string, options?: Partial<Omit<Toast, 'id' | 'type' | 'message'>>) {
		return add({ type: 'error', message, duration: 8000, ...options });
	}

	function warning(message: string, options?: Partial<Omit<Toast, 'id' | 'type' | 'message'>>) {
		return add({ type: 'warning', message, ...options });
	}

	function info(message: string, options?: Partial<Omit<Toast, 'id' | 'type' | 'message'>>) {
		return add({ type: 'info', message, ...options });
	}

	return {
		get toasts() {
			return state.toasts;
		},
		add,
		dismiss,
		pause,
		resume,
		clear,
		success,
		error,
		warning,
		info
	};
}

export const toasts = createToastStore();
