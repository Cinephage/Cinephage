<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import { untrack } from 'svelte';
	import { SettingsSection } from '#lib/components/ui/settings/index.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import { updateEpgSettings } from '#lib/api/livetv.js';

	interface Props {
		syncIntervalHours: number;
		retentionHours: number;
	}

	let { syncIntervalHours, retentionHours }: Props = $props();
	let interval = $state(untrack(() => syncIntervalHours));
	let retention = $state(untrack(() => retentionHours));
	let savedInterval = $state(untrack(() => syncIntervalHours));
	let savedRetention = $state(untrack(() => retentionHours));
	let saving = $state(false);

	const dirty = $derived(interval !== savedInterval || retention !== savedRetention);
	const valid = $derived(
		Number.isInteger(interval) &&
			interval >= 1 &&
			interval <= 168 &&
			Number.isInteger(retention) &&
			retention >= 24 &&
			retention <= 720
	);

	async function save(): Promise<void> {
		if (!valid || saving) return;
		saving = true;
		try {
			const result = await updateEpgSettings({
				syncIntervalHours: interval,
				retentionHours: retention
			});
			if (!result.success) {
				throw new Error(result.error || m.livetv_epgSettings_saveFailed());
			}
			savedInterval = interval;
			savedRetention = retention;
			toasts.success(m.livetv_epgSettings_saved());
		} catch (error) {
			toasts.error(error instanceof Error ? error.message : m.livetv_epgSettings_saveFailed());
		} finally {
			saving = false;
		}
	}
</script>

<SettingsSection title={m.livetv_epgSettings_heading()} description={m.livetv_epgSettings_hint()}>
	<div class="flex flex-wrap items-end gap-3">
		<label class="form-control">
			<span class="label-text pb-1 text-xs text-base-content/60">
				{m.livetv_epgSettings_syncInterval()}
			</span>
			<input
				type="number"
				class="input-bordered input w-28 input-sm"
				min="1"
				max="168"
				bind:value={interval}
			/>
		</label>
		<label class="form-control">
			<span class="label-text pb-1 text-xs text-base-content/60">
				{m.livetv_epgSettings_retention()}
			</span>
			<input
				type="number"
				class="input-bordered input w-28 input-sm"
				min="24"
				max="720"
				bind:value={retention}
			/>
		</label>
		{#if !valid}
			<span class="text-sm text-error">{m.livetv_epgSettings_invalid()}</span>
		{/if}
	</div>
	<div class="mt-4 flex justify-end border-t border-base-300 pt-4">
		<button
			type="button"
			class="btn gap-2 btn-primary btn-sm"
			disabled={!dirty || !valid || saving}
			onclick={save}
		>
			{saving ? m.common_saving() : m.action_save()}
		</button>
	</div>
</SettingsSection>
