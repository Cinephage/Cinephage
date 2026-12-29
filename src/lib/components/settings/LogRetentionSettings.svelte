<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import { onMount } from 'svelte';
	import { SettingsSection } from '#lib/components/ui/settings/index.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import { CAPTURED_LOG_LEVELS, type CapturedLogLevel } from '#lib/logging/log-capture.js';
	import { getLogSettings, updateLogSettings } from '#lib/api/settings.js';

	interface LogSettingsData {
		retentionDays: number;
		defaultRetentionDays: number;
		maxRetentionDays: number;
		minLevel: CapturedLogLevel;
		defaultMinLevel: CapturedLogLevel;
	}

	let loaded = $state<LogSettingsData | null>(null);
	let retentionDays = $state(7);
	let minLevel = $state<CapturedLogLevel>('info');
	let saving = $state(false);

	onMount(() => {
		void (async () => {
			try {
				const settings = await getLogSettings();
				loaded = settings;
				retentionDays = settings.retentionDays;
				minLevel = settings.minLevel ?? 'info';
			} catch {
				/* leave the card in its loading state */
			}
		})();
	});

	function levelLabel(level: string): string {
		return level.charAt(0).toUpperCase() + level.slice(1);
	}

	async function saveLogSettings(): Promise<void> {
		saving = true;
		try {
			const payload = await updateLogSettings({ retentionDays, minLevel });
			retentionDays = payload.retentionDays ?? retentionDays;
			minLevel = payload.minLevel ?? minLevel;
			toasts.success(m.settings_ia_saved());
		} catch (error) {
			toasts.error(error instanceof Error ? error.message : m.settings_ia_saveFailed());
		} finally {
			saving = false;
		}
	}
</script>

<SettingsSection
	startsSecondColumn
	title={m.settings_ia_logRetention()}
	description={m.settings_ia_logRetentionDesc()}
>
	{#if loaded}
		<div class="divide-y divide-base-300">
			<div class="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-0">
				<div class="min-w-0">
					<div class="text-sm font-medium">{m.settings_ia_keepDays()}</div>
					<div class="text-xs text-base-content/60">
						{m.settings_ia_default()}: {loaded.defaultRetentionDays}
						{m.settings_ia_days()}
					</div>
				</div>
				<div class="flex items-center gap-2">
					<input
						type="number"
						class="input-bordered input w-24 input-sm"
						aria-label={m.settings_ia_keepDays()}
						bind:value={retentionDays}
						min="1"
						max={loaded.maxRetentionDays}
					/>
					<span class="text-sm text-base-content/60">{m.settings_ia_days()}</span>
					<button
						type="button"
						class="btn btn-ghost btn-xs"
						onclick={() => (retentionDays = loaded!.defaultRetentionDays)}
					>
						{m.settings_ia_default()}
					</button>
				</div>
			</div>
			<div class="flex flex-wrap items-center justify-between gap-3 py-3">
				<div class="max-w-sm min-w-0">
					<div class="text-sm font-medium">{m.settings_ia_minLevel()}</div>
					<div class="text-xs text-base-content/60">{m.settings_ia_minLevelHelp()}</div>
				</div>
				<div class="flex items-center gap-2">
					<select
						class="select-bordered select w-32 select-sm"
						aria-label={m.settings_ia_minLevel()}
						bind:value={minLevel}
					>
						{#each CAPTURED_LOG_LEVELS as level (level)}
							<option value={level}>{levelLabel(level)}</option>
						{/each}
					</select>
					<button
						type="button"
						class="btn btn-ghost btn-xs"
						onclick={() => (minLevel = loaded!.defaultMinLevel)}
					>
						{m.settings_ia_default()}
					</button>
				</div>
			</div>
		</div>
		<div class="mt-4 flex justify-end border-t border-base-300 pt-4">
			<button
				type="button"
				class="btn gap-2 btn-primary btn-sm"
				onclick={saveLogSettings}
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
