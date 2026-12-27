<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import { HardDrive, Trash2, RefreshCw, Archive, Clock } from '@lucide/svelte';
	import { cleanupStreamingCache } from '#lib/api/settings.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import { SettingsSection } from '#lib/components/ui/settings/index.js';

	interface Props {
		cacheStats: { fileCount: number; totalSizeMB: number; expiredCount: number };
	}

	let { cacheStats }: Props = $props();

	let cleaning = $state(false);
	let cleanupResult = $state<{ cleaned: number; freedMB: number } | null>(null);

	async function handleCleanup() {
		cleaning = true;
		try {
			const result = await cleanupStreamingCache();
			cleanupResult = {
				cleaned: ((result as Record<string, unknown>).cleaned as number) ?? 0,
				freedMB: ((result as Record<string, unknown>).freedMB as number) ?? 0
			};
			toasts.success(m.settings_streaming_expiredCleaned());
		} catch (error) {
			toasts.error(error instanceof Error ? error.message : m.settings_streaming_failedToClean());
		} finally {
			cleaning = false;
		}
	}
</script>

<SettingsSection
	title={m.settings_streaming_extractionCache()}
	description={m.settings_streaming_extractionCacheDescription()}
>
	<div class="grid gap-3 sm:grid-cols-3">
		<div class="rounded-lg border border-base-300 bg-base-100 p-3">
			<div class="flex items-center gap-1.5 text-xs text-base-content/60">
				<Archive class="h-3.5 w-3.5" />
				{m.settings_streaming_cachedFiles()}
			</div>
			<div class="mt-1 text-xl font-bold">{cacheStats.fileCount}</div>
		</div>
		<div class="rounded-lg border border-base-300 bg-base-100 p-3">
			<div class="flex items-center gap-1.5 text-xs text-base-content/60">
				<HardDrive class="h-3.5 w-3.5" />
				{m.settings_streaming_cacheSize()}
			</div>
			<div class="mt-1 text-xl font-bold">
				{cacheStats.totalSizeMB >= 1024
					? `${(cacheStats.totalSizeMB / 1024).toFixed(1)} GB`
					: `${cacheStats.totalSizeMB} MB`}
			</div>
		</div>
		<div class="rounded-lg border border-base-300 bg-base-100 p-3">
			<div class="flex items-center gap-1.5 text-xs text-base-content/60">
				<Clock class="h-3.5 w-3.5" />
				{m.settings_streaming_expired()}
			</div>
			<div class="mt-1 text-xl font-bold">{cacheStats.expiredCount}</div>
			<div class="text-xs text-base-content/60">{m.settings_streaming_pendingCleanup()}</div>
		</div>
	</div>

	{#if cleanupResult}
		<div class="mt-3 alert alert-success">
			<span>
				{m.settings_streaming_cleanedUpResult({
					count: String(cleanupResult.cleaned),
					size:
						cleanupResult.freedMB >= 1024
							? `${(cleanupResult.freedMB / 1024).toFixed(1)} GB`
							: `${cleanupResult.freedMB} MB`
				})}
			</span>
		</div>
	{/if}

	<div class="mt-4 flex justify-end border-t border-base-300 pt-4">
		<button
			type="button"
			class="btn gap-2 btn-outline btn-sm btn-warning"
			onclick={handleCleanup}
			disabled={cleaning}
		>
			{#if cleaning}
				<RefreshCw class="h-4 w-4 animate-spin" />
				{m.settings_streaming_cleaning()}
			{:else}
				<Trash2 class="h-4 w-4" />
				{m.settings_streaming_cleanExpiredFiles()}
			{/if}
		</button>
	</div>
</SettingsSection>
