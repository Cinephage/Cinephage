<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import { Loader2 } from '@lucide/svelte';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import { SettingsPage, SettingsSection } from '#lib/components/ui/settings/index.js';
	import { ToggleSetting } from '#lib/components/ui/modal/index.js';
	import {
		getPlaybackSettings,
		savePlaybackSettings,
		type PlaybackSettingsResponse
	} from '#lib/api/settings.js';

	let loading = $state(true);
	let saving = $state(false);
	let settings = $state<PlaybackSettingsResponse | null>(null);

	$effect(() => {
		void load();
	});

	async function load() {
		loading = true;
		try {
			settings = await getPlaybackSettings();
		} catch {
			toasts.error(m.settings_playback_loadFailed());
		} finally {
			loading = false;
		}
	}

	async function save() {
		if (!settings) return;
		saving = true;
		try {
			settings = await savePlaybackSettings({
				enabled: settings.enabled,
				maxConcurrentJobs: settings.maxConcurrentJobs,
				threadsPerJob: settings.threadsPerJob,
				idleTimeoutSec: settings.idleTimeoutSec,
				maxEncodeAheadSec: settings.maxEncodeAheadSec,
				maxBitrateMbps: settings.maxBitrateMbps,
				tempDir: settings.tempDir
			});
			toasts.success(m.settings_playback_saved());
		} catch (error) {
			toasts.error(error instanceof Error ? error.message : m.settings_playback_saveFailed());
		} finally {
			saving = false;
		}
	}
</script>

<svelte:head>
	<title>{m.nav_playback()} - {m.common_appName()}</title>
</svelte:head>

<SettingsPage title={m.nav_playback()} subtitle={m.settings_playback_subtitle()}>
	{#snippet actions()}
		<button
			type="button"
			class="btn gap-1.5 btn-primary btn-sm"
			disabled={saving || loading}
			onclick={save}
		>
			{#if saving}
				<Loader2 class="h-4 w-4 animate-spin" />
			{/if}
			{m.action_save()}
		</button>
	{/snippet}

	{#if loading || !settings}
		<div class="flex items-center justify-center py-16">
			<Loader2 class="h-6 w-6 animate-spin text-base-content/40" />
		</div>
	{:else}
		<SettingsSection
			title={m.settings_playback_transcodingSection()}
			description={m.settings_playback_sessionsNote()}
		>
			<div class="space-y-4">
				<ToggleSetting
					checked={settings.enabled}
					label={m.settings_playback_enabled()}
					description={m.settings_playback_enabledHint()}
					onchange={() => {
						settings!.enabled = !settings!.enabled;
					}}
				/>

				<div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
					<div class="form-control min-w-0">
						<label
							class="label flex-wrap items-start gap-2 whitespace-normal"
							for="playbackMaxJobs"
						>
							<span class="label-text">{m.settings_playback_maxConcurrentJobs()}</span>
						</label>
						<input
							id="playbackMaxJobs"
							type="number"
							min="1"
							max="8"
							step="1"
							bind:value={settings.maxConcurrentJobs}
							disabled={!settings.enabled}
							class="input-bordered input w-full min-w-0 input-sm"
						/>
						<div class="label whitespace-normal">
							<span class="label-text-alt wrap-break-word text-base-content/50">
								{m.settings_playback_maxConcurrentJobsHint()}
							</span>
						</div>
					</div>

					<div class="form-control min-w-0">
						<label
							class="label flex-wrap items-start gap-2 whitespace-normal"
							for="playbackThreads"
						>
							<span class="label-text">{m.settings_playback_threadsPerJob()}</span>
						</label>
						<input
							id="playbackThreads"
							type="number"
							min="0"
							max="64"
							step="1"
							bind:value={settings.threadsPerJob}
							disabled={!settings.enabled}
							class="input-bordered input w-full min-w-0 input-sm"
						/>
						<div class="label whitespace-normal">
							<span class="label-text-alt wrap-break-word text-base-content/50">
								{m.settings_playback_threadsPerJobHint()}
							</span>
						</div>
					</div>

					<div class="form-control min-w-0">
						<label class="label flex-wrap items-start gap-2 whitespace-normal" for="playbackIdle">
							<span class="label-text">{m.settings_playback_idleTimeoutSec()}</span>
						</label>
						<input
							id="playbackIdle"
							type="number"
							min="10"
							max="3600"
							step="1"
							bind:value={settings.idleTimeoutSec}
							disabled={!settings.enabled}
							class="input-bordered input w-full min-w-0 input-sm"
						/>
						<div class="label whitespace-normal">
							<span class="label-text-alt wrap-break-word text-base-content/50">
								{m.settings_playback_idleTimeoutSecHint()}
							</span>
						</div>
					</div>

					<div class="form-control min-w-0">
						<label
							class="label flex-wrap items-start gap-2 whitespace-normal"
							for="playbackEncodeAhead"
						>
							<span class="label-text">{m.settings_playback_maxEncodeAheadSec()}</span>
						</label>
						<input
							id="playbackEncodeAhead"
							type="number"
							min="0"
							max="3600"
							step="1"
							bind:value={settings.maxEncodeAheadSec}
							disabled={!settings.enabled}
							class="input-bordered input w-full min-w-0 input-sm"
						/>
						<div class="label whitespace-normal">
							<span class="label-text-alt wrap-break-word text-base-content/50">
								{m.settings_playback_maxEncodeAheadSecHint()}
							</span>
						</div>
					</div>

					<div class="form-control min-w-0">
						<label
							class="label flex-wrap items-start gap-2 whitespace-normal"
							for="playbackBitrate"
						>
							<span class="label-text">{m.settings_playback_maxBitrateMbps()}</span>
						</label>
						<input
							id="playbackBitrate"
							type="number"
							min="0"
							max="1000"
							step="0.5"
							bind:value={settings.maxBitrateMbps}
							disabled={!settings.enabled}
							class="input-bordered input w-full min-w-0 input-sm"
						/>
						<div class="label whitespace-normal">
							<span class="label-text-alt wrap-break-word text-base-content/50">
								{m.settings_playback_maxBitrateMbpsHint()}
							</span>
						</div>
					</div>
				</div>

				<div class="form-control w-full min-w-0">
					<label class="label flex-wrap items-start gap-2 whitespace-normal" for="playbackTempDir">
						<span class="label-text">{m.settings_playback_tempDir()}</span>
					</label>
					<input
						id="playbackTempDir"
						type="text"
						bind:value={settings.tempDir}
						placeholder="<DATA_DIR>/transcode"
						class="input-bordered input w-full min-w-0 input-sm"
						disabled={!settings.enabled}
					/>
					<div class="label whitespace-normal">
						<span class="label-text-alt wrap-break-word text-base-content/50">
							{m.settings_playback_tempDirHint()}
						</span>
					</div>
					{#if settings.resolvedTempDir}
						<p class="text-xs break-all text-base-content/60">
							{m.settings_playback_resolvedTempDir({ path: settings.resolvedTempDir })}
						</p>
					{/if}
				</div>
			</div>
		</SettingsSection>
	{/if}
</SettingsPage>
