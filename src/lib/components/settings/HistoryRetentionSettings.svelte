<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import { onMount } from 'svelte';
	import { SettingsSection } from '#lib/components/ui/settings/index.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import { formatBytes } from '#lib/utils/format.js';
	import {
		getHistoryRetention,
		saveHistoryRetention,
		getStorageForecast,
		type HistoryRetentionSettings,
		type StorageForecast
	} from '#lib/api/history-retention.js';

	let retention = $state<HistoryRetentionSettings | null>(null);
	let forecast = $state<StorageForecast | null>(null);
	let saving = $state(false);

	onMount(() => {
		void (async () => {
			try {
				[retention, forecast] = await Promise.all([getHistoryRetention(), getStorageForecast()]);
			} catch {
				/* leave the card in its loading state */
			}
		})();
	});

	async function saveRetention(): Promise<void> {
		if (!retention) return;
		saving = true;
		try {
			await saveHistoryRetention(retention);
			toasts.success(m.settings_history_saved());
			forecast = await getStorageForecast();
		} catch (e) {
			toasts.error(e instanceof Error ? e.message : m.settings_history_failed());
		} finally {
			saving = false;
		}
	}
</script>

<SettingsSection title={m.settings_history_title()} description={m.settings_history_description()}>
	{#if retention}
		<div class="space-y-4">
			<div class="grid gap-3 sm:grid-cols-3">
				<div class="form-control">
					<label class="label py-1" for="h-file">
						<span class="label-text">{m.settings_history_file_days()}</span>
					</label>
					<input
						id="h-file"
						type="number"
						class="input-bordered input w-full input-sm"
						bind:value={retention.fileHistoryDays}
						min="0"
						max="3650"
					/>
					<span class="mt-1 text-xs leading-snug text-base-content/60">
						{m.settings_history_file_days_help()}
					</span>
				</div>
				<div class="form-control">
					<label class="label py-1" for="h-library">
						<span class="label-text">{m.settings_history_library_days()}</span>
					</label>
					<input
						id="h-library"
						type="number"
						class="input-bordered input w-full input-sm"
						bind:value={retention.libraryHistoryDays}
						min="0"
						max="3650"
					/>
					<span class="mt-1 text-xs leading-snug text-base-content/60">
						{m.settings_history_library_days_help()}
					</span>
				</div>
				<div class="form-control">
					<label class="label py-1" for="h-scan">
						<span class="label-text">{m.settings_history_scan_days()}</span>
					</label>
					<input
						id="h-scan"
						type="number"
						class="input-bordered input w-full input-sm"
						bind:value={retention.scanHistoryDays}
						min="0"
						max="3650"
					/>
					<span class="mt-1 text-xs leading-snug text-base-content/60">
						{m.settings_history_scan_days_help()}
					</span>
				</div>
			</div>

			{#if forecast}
				<div class="rounded-lg border border-base-300 bg-base-100 p-3">
					<div class="text-xs font-semibold tracking-wide text-base-content/60 uppercase">
						{m.settings_history_forecast()}
					</div>
					<div class="mt-2 grid gap-3 text-sm sm:grid-cols-3">
						<div>
							<div class="text-xs text-base-content/60">
								{m.settings_history_forecast_current()}
							</div>
							<div class="font-mono font-semibold">
								{formatBytes(forecast.currentEstimatedBytes)}
							</div>
						</div>
						<div>
							<div class="text-xs text-base-content/60">{m.settings_history_forecast_30d()}</div>
							<div class="font-mono font-semibold">{formatBytes(forecast.projectedBytes30d)}</div>
						</div>
						<div>
							<div class="text-xs text-base-content/60">{m.settings_history_forecast_90d()}</div>
							<div class="font-mono font-semibold">{formatBytes(forecast.projectedBytes90d)}</div>
						</div>
					</div>
				</div>
			{/if}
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
			<span class="loading loading-spinner text-base-content/30"></span>
		</div>
	{/if}
</SettingsSection>
