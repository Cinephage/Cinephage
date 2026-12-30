<script lang="ts">
	import { onDestroy } from 'svelte';
	import * as m from '#lib/paraglide/messages.js';
	import { Loader2 } from '@lucide/svelte';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import { SettingsPage, SettingsSection } from '#lib/components/ui/settings/index.js';
	import { ToggleSetting } from '#lib/components/ui/modal/index.js';
	import {
		getActivePlaybackSessions,
		getGraphicsCards,
		getPlaybackSettings,
		savePlaybackSettings,
		stopPlaybackSession,
		type PlaybackSessionSummary,
		type PlaybackSettingsResponse
	} from '#lib/api/settings.js';
	import type { GraphicsCard, GraphicsCardsResponse } from '#lib/types/playback.js';

	let loading = $state(true);
	let saving = $state(false);
	let settings = $state<PlaybackSettingsResponse | null>(null);
	let graphics = $state<GraphicsCardsResponse | null>(null);
	let graphicsLoading = $state(false);
	const nvidiaCards = $derived(graphics?.cards.filter((card) => card.encoder === 'nvenc') ?? []);
	const vaapiCards = $derived(graphics?.cards.filter((card) => card.encoder === 'vaapi') ?? []);
	const hardwareOff = $derived(!settings?.enabled || settings.transcodeAcceleration === 'off');

	$effect(() => {
		void load();
	});

	let sessions = $state<PlaybackSessionSummary[]>([]);
	let sessionsLoading = $state(false);
	let sessionsError = $state<string | null>(null);
	let stoppingIds = $state<Record<string, boolean>>({});
	let sessionsTimer: ReturnType<typeof setInterval> | null = null;

	onDestroy(() => {
		if (sessionsTimer) clearInterval(sessionsTimer);
	});

	function formatSeconds(value: number | null | undefined): string {
		if (!value || !Number.isFinite(value)) return '0:00';
		const total = Math.max(0, Math.floor(value));
		const h = Math.floor(total / 3600);
		const mins = Math.floor((total % 3600) / 60);
		const secs = total % 60;
		return h > 0
			? `${h}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
			: `${mins}:${String(secs).padStart(2, '0')}`;
	}

	function methodLabel(method: PlaybackSessionSummary['method']): string {
		return method === 'transcode'
			? m.settings_playback_methodTranscode()
			: method === 'remux'
				? m.settings_playback_methodRemux()
				: m.settings_playback_methodDirect();
	}

	async function loadSessions() {
		if (sessionsLoading) return;
		sessionsLoading = true;
		sessionsError = null;
		try {
			sessions = await getActivePlaybackSessions();
		} catch (error) {
			sessionsError =
				error instanceof Error ? error.message : m.settings_playback_sessionsLoadFailed();
		} finally {
			sessionsLoading = false;
		}
	}

	async function loadGraphicsCards() {
		graphicsLoading = true;
		try {
			graphics = await getGraphicsCards();
		} catch {
			// The settings work without it.
			graphics = null;
		} finally {
			graphicsLoading = false;
		}
	}

	function cardLabel(card: GraphicsCard): string {
		return `${card.name} (${card.encoder === 'nvenc' ? 'NVENC' : card.id.replace('/dev/dri/', '')})`;
	}

	function cardStatus(card: GraphicsCard): string {
		if (card.problem === 'access') {
			return m.settings_playback_graphicsCardNoAccess({ device: card.id });
		}
		if (!card.works) return m.settings_playback_graphicsCardFailed({ error: card.error ?? '-' });
		if (card.encoder === 'vaapi' && !card.tonemap) return m.settings_playback_graphicsCardNoHdr();
		return m.settings_playback_graphicsCardWorks();
	}

	async function stopSession(id: string) {
		stoppingIds = { ...stoppingIds, [id]: true };
		try {
			await stopPlaybackSession(id);
			await loadSessions();
		} catch (error) {
			sessionsError =
				error instanceof Error ? error.message : m.settings_playback_sessionStopFailed();
		} finally {
			const next = { ...stoppingIds };
			delete next[id];
			stoppingIds = next;
		}
	}

	async function load() {
		loading = true;
		try {
			settings = await getPlaybackSettings();
			void loadSessions();
			void loadGraphicsCards();
			if (!sessionsTimer) {
				sessionsTimer = setInterval(() => void loadSessions(), 5000);
			}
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
				transcodeAcceleration: settings.transcodeAcceleration,
				transcodeGpuIndex: settings.transcodeGpuIndex,
				transcodeVaapiDevice: settings.transcodeVaapiDevice,
				transcodeHardwareDecode: settings.transcodeHardwareDecode,
				transcodeHardwareTonemap: settings.transcodeHardwareTonemap,
				transcodeQuality: settings.transcodeQuality,
				adaptiveBitrate: settings.adaptiveBitrate,
				trickplayEnabled: settings.trickplayEnabled,
				trickplayIntervalSec: settings.trickplayIntervalSec,
				trickplayWidth: settings.trickplayWidth,
				maxBitrateMbps: settings.maxBitrateMbps,
				tempDir: settings.tempDir
			});
			toasts.success(m.settings_playback_saved());
			void loadGraphicsCards();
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
			<Loader2 class="h-6 w-6 animate-spin text-base-content/60" />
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
							<span class="label-text-alt wrap-break-word text-base-content/60">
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
							<span class="label-text-alt wrap-break-word text-base-content/60">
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
							<span class="label-text-alt wrap-break-word text-base-content/60">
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
							<span class="label-text-alt wrap-break-word text-base-content/60">
								{m.settings_playback_maxEncodeAheadSecHint()}
							</span>
						</div>
					</div>

					<div class="form-control min-w-0">
						<label
							class="label flex-wrap items-start gap-2 whitespace-normal"
							for="playbackQuality"
						>
							<span class="label-text">{m.settings_playback_transcodeQuality()}</span>
						</label>
						<select
							id="playbackQuality"
							bind:value={settings.transcodeQuality}
							disabled={!settings.enabled}
							class="select-bordered select w-full min-w-0 select-sm"
						>
							<option value="low">{m.settings_playback_transcodeQualityLow()}</option>
							<option value="balanced">{m.settings_playback_transcodeQualityBalanced()}</option>
							<option value="high">{m.settings_playback_transcodeQualityHigh()}</option>
						</select>
						<div class="label whitespace-normal">
							<span class="label-text-alt wrap-break-word text-base-content/60">
								{m.settings_playback_transcodeQualityHint()}
							</span>
						</div>
					</div>

					<div class="form-control min-w-0">
						<label
							class="label flex-wrap items-start gap-2 whitespace-normal"
							for="playbackAdaptive"
						>
							<span class="label-text">{m.settings_playback_adaptiveBitrate()}</span>
						</label>
						<select
							id="playbackAdaptive"
							bind:value={settings.adaptiveBitrate}
							disabled={!settings.enabled}
							class="select-bordered select w-full min-w-0 select-sm"
						>
							<option value="auto">{m.settings_playback_adaptiveBitrateAuto()}</option>
							<option value="on">{m.settings_playback_adaptiveBitrateOn()}</option>
							<option value="off">{m.settings_playback_adaptiveBitrateOff()}</option>
						</select>
						<div class="label whitespace-normal">
							<span class="label-text-alt wrap-break-word text-base-content/60">
								{m.settings_playback_adaptiveBitrateHint()}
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
							<span class="label-text-alt wrap-break-word text-base-content/60">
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
						<span class="label-text-alt wrap-break-word text-base-content/60">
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

		<SettingsSection
			startsSecondColumn
			title={m.settings_playback_hardwareSection()}
			description={m.settings_playback_transcodeAccelerationHint()}
		>
			<div class="space-y-4">
				<div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
					<div class="form-control min-w-0">
						<label
							class="label flex-wrap items-start gap-2 whitespace-normal"
							for="playbackAcceleration"
						>
							<span class="label-text">{m.settings_playback_transcodeAcceleration()}</span>
						</label>
						<select
							id="playbackAcceleration"
							bind:value={settings.transcodeAcceleration}
							disabled={!settings.enabled}
							class="select-bordered select w-full min-w-0 select-sm"
						>
							<option value="auto">{m.settings_playback_transcodeAccelerationAuto()}</option>
							<option value="nvenc">{m.settings_playback_transcodeAccelerationNvenc()}</option>
							<option value="vaapi">{m.settings_playback_transcodeAccelerationVaapi()}</option>
							<option value="qsv">{m.settings_playback_transcodeAccelerationQsv()}</option>
							<option value="off">{m.settings_playback_transcodeAccelerationOff()}</option>
						</select>
					</div>

					{#if nvidiaCards.length > 0 && ['auto', 'nvenc'].includes(settings.transcodeAcceleration)}
						<div class="form-control min-w-0">
							<label
								class="label flex-wrap items-start gap-2 whitespace-normal"
								for="playbackGpuIndex"
							>
								<span class="label-text">{m.settings_playback_transcodeGpuIndex()}</span>
							</label>
							<select
								id="playbackGpuIndex"
								bind:value={settings.transcodeGpuIndex}
								disabled={!settings.enabled}
								class="select-bordered select w-full min-w-0 select-sm"
							>
								{#each nvidiaCards as card (card.id)}
									<option value={Number(card.id)}>{card.id}: {card.name}</option>
								{/each}
								{#if !nvidiaCards.some((card) => Number(card.id) === settings?.transcodeGpuIndex)}
									<option value={settings.transcodeGpuIndex}>{settings.transcodeGpuIndex}</option>
								{/if}
							</select>
						</div>
					{/if}

					{#if (vaapiCards.length > 0 || settings.transcodeVaapiDevice) && ['auto', 'vaapi', 'qsv'].includes(settings.transcodeAcceleration)}
						<div class="form-control min-w-0">
							<label
								class="label flex-wrap items-start gap-2 whitespace-normal"
								for="playbackVaapiDevice"
							>
								<span class="label-text">{m.settings_playback_transcodeVaapiDevice()}</span>
							</label>
							<select
								id="playbackVaapiDevice"
								bind:value={settings.transcodeVaapiDevice}
								disabled={!settings.enabled}
								class="select-bordered select w-full min-w-0 select-sm"
							>
								<option value="">{m.settings_playback_graphicsCardFirst()}</option>
								{#each vaapiCards as card (card.id)}
									<option value={card.id}>{cardLabel(card)}</option>
								{/each}
								{#if settings.transcodeVaapiDevice && !vaapiCards.some((card) => card.id === settings?.transcodeVaapiDevice)}
									<option value={settings.transcodeVaapiDevice}>
										{settings.transcodeVaapiDevice}
									</option>
								{/if}
							</select>
						</div>
					{/if}
				</div>

				{#if graphicsLoading}
					<p class="flex items-center gap-2 text-sm text-base-content/60">
						<Loader2 class="h-4 w-4 animate-spin" />
						{m.settings_playback_graphicsCardsTesting()}
					</p>
				{:else if graphics && graphics.cards.length === 0}
					<p class="text-sm text-base-content/60">{m.settings_playback_graphicsCardsNone()}</p>
				{:else if graphics}
					<ul class="space-y-2">
						{#each graphics.cards as card (card.encoder + card.id)}
							{const inUse = $derived(
								graphics.active?.encoder === card.encoder && graphics.active.id === card.id
							)}
							<li class="rounded-lg bg-base-300/50 px-3 py-2 text-sm">
								<div class="flex flex-wrap items-center gap-2">
									<span
										class="h-2 w-2 shrink-0 rounded-full {card.works ? 'bg-success' : 'bg-error'}"
									></span>
									<span class="font-medium wrap-break-word">{cardLabel(card)}</span>
									{#if inUse}
										<span class="badge badge-sm badge-success">
											{m.settings_playback_graphicsCardInUse()}
										</span>
									{/if}
								</div>
								<p class="mt-1 text-xs wrap-break-word text-base-content/60">{cardStatus(card)}</p>
							</li>
						{/each}
					</ul>
				{/if}

				<div>
					<ToggleSetting
						checked={settings.transcodeHardwareDecode}
						label={m.settings_playback_transcodeHardwareDecode()}
						description={m.settings_playback_transcodeHardwareDecodeHint()}
						disabled={hardwareOff}
						onchange={() => {
							settings!.transcodeHardwareDecode = !settings!.transcodeHardwareDecode;
						}}
					/>
					<ToggleSetting
						checked={settings.transcodeHardwareTonemap}
						label={m.settings_playback_transcodeHardwareTonemap()}
						description={m.settings_playback_transcodeHardwareTonemapHint()}
						disabled={hardwareOff || settings.transcodeAcceleration === 'nvenc'}
						onchange={() => {
							settings!.transcodeHardwareTonemap = !settings!.transcodeHardwareTonemap;
						}}
					/>
				</div>
			</div>
		</SettingsSection>

		<SettingsSection
			title={m.settings_playback_trickplaySection()}
			description={m.settings_playback_trickplayHint()}
		>
			<div class="space-y-4">
				<ToggleSetting
					checked={settings.trickplayEnabled}
					label={m.settings_playback_trickplayEnabled()}
					description={m.settings_playback_trickplayEnabledHint()}
					onchange={() => {
						settings!.trickplayEnabled = !settings!.trickplayEnabled;
					}}
				/>

				<div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
					<div class="form-control min-w-0">
						<label
							class="label flex-wrap items-start gap-2 whitespace-normal"
							for="playbackTrickplayInterval"
						>
							<span class="label-text">{m.settings_playback_trickplayIntervalSec()}</span>
						</label>
						<input
							id="playbackTrickplayInterval"
							type="number"
							min="2"
							max="60"
							step="1"
							bind:value={settings.trickplayIntervalSec}
							disabled={!settings.trickplayEnabled}
							class="input-bordered input w-full min-w-0 input-sm"
						/>
						<div class="label whitespace-normal">
							<span class="label-text-alt wrap-break-word text-base-content/60">
								{m.settings_playback_trickplayIntervalSecHint()}
							</span>
						</div>
					</div>

					<div class="form-control min-w-0">
						<label
							class="label flex-wrap items-start gap-2 whitespace-normal"
							for="playbackTrickplayWidth"
						>
							<span class="label-text">{m.settings_playback_trickplayWidth()}</span>
						</label>
						<input
							id="playbackTrickplayWidth"
							type="number"
							min="160"
							max="640"
							step="2"
							bind:value={settings.trickplayWidth}
							disabled={!settings.trickplayEnabled}
							class="input-bordered input w-full min-w-0 input-sm"
						/>
						<div class="label whitespace-normal">
							<span class="label-text-alt wrap-break-word text-base-content/60">
								{m.settings_playback_trickplayWidthHint()}
							</span>
						</div>
					</div>
				</div>

				{#if settings.resolvedTrickplayDir}
					<p class="text-xs break-all text-base-content/60">
						{m.settings_playback_trickplayResolvedDir({ path: settings.resolvedTrickplayDir })}
					</p>
				{/if}
				<p class="text-xs text-base-content/60">{m.settings_playback_trickplayTaskHint()}</p>
			</div>
		</SettingsSection>

		<SettingsSection
			title={m.settings_playback_activeSessions()}
			description={m.settings_playback_activeSessionsHint()}
		>
			<div class="space-y-3">
				<div class="flex justify-end">
					<button
						type="button"
						class="btn btn-ghost btn-sm"
						disabled={sessionsLoading}
						onclick={() => void loadSessions()}
					>
						{m.settings_playback_sessionsRefresh()}
					</button>
				</div>
				{#if sessionsError}
					<p class="text-sm text-error" role="alert">{sessionsError}</p>
				{/if}
				{#if sessions.length === 0}
					<p class="text-sm text-base-content/60">{m.settings_playback_sessionsEmpty()}</p>
				{:else}
					<ul class="space-y-2">
						{#each sessions as session (session.id)}
							<li
								class="flex items-center justify-between gap-4 rounded-xl bg-base-200/50 px-4 py-3"
							>
								<div class="min-w-0">
									<p class="truncate font-semibold">{session.title}</p>
									<p class="text-xs text-base-content/60">
										{#if session.subtitle}{session.subtitle} ·
										{/if}
										{methodLabel(session.method)} · {session.status} ·
										{formatSeconds(session.startPositionSec)} /
										{formatSeconds(session.durationSec)} · {session.userId.slice(0, 8)}
									</p>
								</div>
								<button
									type="button"
									class="btn btn-error btn-sm"
									disabled={Boolean(stoppingIds[session.id])}
									onclick={() => void stopSession(session.id)}
								>
									{stoppingIds[session.id]
										? m.settings_playback_sessionStopping()
										: m.settings_playback_sessionStop()}
								</button>
							</li>
						{/each}
					</ul>
				{/if}
			</div>
		</SettingsSection>
	{/if}
</SettingsPage>
