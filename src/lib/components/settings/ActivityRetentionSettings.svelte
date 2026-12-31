<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import { onMount } from 'svelte';
	import { SettingsSection } from '#lib/components/ui/settings/index.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import { getActivitySettings, setRetentionDays } from '#lib/api/activity.js';

	let loaded = $state<{ retentionDays: number; defaultRetentionDays?: number } | null>(null);
	let retentionDays = $state(90);
	let saving = $state(false);

	onMount(() => {
		void (async () => {
			try {
				const settings = await getActivitySettings();
				loaded = settings;
				retentionDays = settings.retentionDays;
			} catch {
				/* leave the card in its loading state */
			}
		})();
	});

	const dayLabels: Record<number, () => string> = {
		7: m.activity_history_days7,
		14: m.activity_history_days14,
		30: m.activity_history_days30,
		60: m.activity_history_days60,
		90: m.activity_history_days90
	};

	const dayOptions = $derived.by(() => {
		const days = [7, 14, 30, 60, 90];
		if (loaded && !days.includes(loaded.retentionDays)) {
			days.push(loaded.retentionDays);
			days.sort((a, b) => a - b);
		}
		return days.map((daysValue) => ({
			value: daysValue,
			label: dayLabels[daysValue]?.() ?? `${daysValue} ${m.settings_ia_days()}`
		}));
	});

	async function saveRetention(): Promise<void> {
		saving = true;
		try {
			const payload = await setRetentionDays(retentionDays);
			retentionDays = payload.retentionDays ?? retentionDays;
			toasts.success(m.toast_activity_retentionUpdated({ count: retentionDays }));
		} catch (error) {
			toasts.error(
				error instanceof Error ? error.message : m.toast_activity_failedToSaveRetention()
			);
		} finally {
			saving = false;
		}
	}
</script>

<SettingsSection
	title={m.settings_ia_activityRetention()}
	description={m.settings_ia_activityRetentionDesc()}
>
	{#if loaded}
		<div class="flex flex-wrap items-center justify-between gap-3 py-1">
			<div class="min-w-0">
				<div class="text-sm font-medium">{m.activity_history_retention()}</div>
				<div class="text-xs text-base-content/60">
					{m.settings_ia_default()}: {loaded.retentionDays}
					{m.settings_ia_days()}
				</div>
			</div>
			<div class="flex items-center gap-2">
				<select
					class="select-bordered select w-32 select-sm"
					aria-label={m.activity_history_retention()}
					bind:value={retentionDays}
				>
					{#each dayOptions as option (option.value)}
						<option value={option.value}>{option.label}</option>
					{/each}
				</select>
				<button
					type="button"
					class="btn btn-ghost btn-xs"
					onclick={() => (retentionDays = loaded!.retentionDays)}
				>
					{m.settings_ia_default()}
				</button>
			</div>
		</div>
		<div class="mt-4 flex justify-end border-t border-base-300 pt-4">
			<button
				type="button"
				class="btn gap-2 btn-primary btn-sm"
				onclick={saveRetention}
				disabled={saving}
			>
				{saving ? m.common_saving() : m.action_save()}
			</button>
		</div>
	{:else}
		<div class="flex justify-center py-6">
			<span class="loading loading-spinner text-base-content/60"></span>
		</div>
	{/if}
</SettingsSection>
