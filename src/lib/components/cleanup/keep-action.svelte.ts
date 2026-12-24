import { Lock, LockOpen } from '@lucide/svelte';
import * as m from '#lib/paraglide/messages.js';
import { setCleanupKept } from '#lib/api/cleanup.js';
import { toasts } from '#lib/stores/toast.svelte.js';
import type { DetailAction } from '#lib/components/library/detail-actions.js';

/**
 * The menu entry that keeps a title from the cleanup rules. No entry when the
 * state is null: there is no rule to keep it from.
 */
export function createKeepAction(
	kind: 'movie' | 'series',
	title: () => { id: string; kept: boolean | null }
) {
	let kept = $derived(title().kept);

	async function toggle() {
		const next = !kept;
		try {
			await setCleanupKept(kind, title().id, next);
			kept = next;
			toasts.success(next ? m.cleanup_nowKept() : m.cleanup_noLongerKept());
		} catch (error) {
			toasts.error(error instanceof Error ? error.message : String(error));
		}
	}

	return {
		get entries(): DetailAction[] {
			if (kept === null) return [];
			return [
				{
					key: 'cleanup-keep',
					icon: kept ? LockOpen : Lock,
					label: kept ? m.cleanup_letGo() : m.cleanup_neverCleanUp(),
					onSelect: () => void toggle()
				}
			];
		}
	};
}
