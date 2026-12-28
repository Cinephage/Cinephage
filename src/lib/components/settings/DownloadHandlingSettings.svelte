<script lang="ts">
	import { untrack } from 'svelte';
	import { Clock, Check, RefreshCw, Skull } from '@lucide/svelte';
	import type { DeadTorrentSettingsForm } from '#lib/api/monitoring.js';
	import { SettingsSection } from '#lib/components/ui/settings/index.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import { updateMonitoringSettings } from '#lib/api/index.js';
	import * as m from '#lib/paraglide/messages.js';
	import { formatDuration } from '#lib/utils/format.js';

	interface Props {
		stalledTimeoutMinutes: number;
		stalledProgressTimeoutMinutes: number;
		stalledProgressThreshold: number;
		stalledBlocklistHours: number;
		deadTorrentSettings: DeadTorrentSettingsForm;
		importRecoveryEnabled: boolean;
	}

	let {
		stalledTimeoutMinutes,
		stalledProgressTimeoutMinutes,
		stalledProgressThreshold,
		stalledBlocklistHours,
		deadTorrentSettings,
		importRecoveryEnabled
	}: Props = $props();

	interface StalledValues {
		timeout: number;
		progressTimeout: number;
		threshold: number;
		blocklistHours: number;
	}

	let stalledTimeout = $state(untrack(() => stalledTimeoutMinutes));
	let stalledProgressTimeout = $state(untrack(() => stalledProgressTimeoutMinutes));
	let stalledThreshold = $state(untrack(() => stalledProgressThreshold));
	let stalledBlocklist = $state(untrack(() => stalledBlocklistHours));
	let stalledBaseline = $state<StalledValues>(
		untrack(() => ({
			timeout: stalledTimeoutMinutes,
			progressTimeout: stalledProgressTimeoutMinutes,
			threshold: stalledProgressThreshold,
			blocklistHours: stalledBlocklistHours
		}))
	);
	let saveStalledBehaviorSuccess = $state(false);

	let deadTorrent = $state<DeadTorrentSettingsForm>(untrack(() => ({ ...deadTorrentSettings })));
	let deadTorrentBaseline = $state<DeadTorrentSettingsForm>(
		untrack(() => ({ ...deadTorrentSettings }))
	);
	let saveDeadTorrentSuccess = $state(false);

	let importRecovery = $state(untrack(() => importRecoveryEnabled));
	let savingImportRecovery = $state(false);

	const minutesLabel = (minutes: number) => formatDuration(minutes * 60_000);

	function errorMessage(error: unknown): string {
		return error instanceof Error && error.message ? error.message : m.common_failedToSave();
	}

	$effect(() => {
		const values = { ...deadTorrent };
		const keys = Object.keys(values) as (keyof DeadTorrentSettingsForm)[];
		if (keys.every((key) => values[key] === deadTorrentBaseline[key])) return;
		// Skip half-typed numbers (an emptied input binds as null)
		if (keys.some((key) => values[key] === null || values[key] === undefined)) return;

		const timer = setTimeout(async () => {
			try {
				await updateMonitoringSettings(values);
				deadTorrentBaseline = { ...values };
				saveDeadTorrentSuccess = true;
				setTimeout(() => (saveDeadTorrentSuccess = false), 2000);
				toasts.success(m.toast_settings_stalledSettingsUpdated());
			} catch (error) {
				toasts.error(errorMessage(error));
			}
		}, 600);

		return () => clearTimeout(timer);
	});

	$effect(() => {
		const values: StalledValues = {
			timeout: stalledTimeout,
			progressTimeout: stalledProgressTimeout,
			threshold: stalledThreshold,
			blocklistHours: stalledBlocklist
		};
		const keys = Object.keys(values) as (keyof StalledValues)[];
		if (keys.every((key) => values[key] === stalledBaseline[key])) return;

		const timer = setTimeout(async () => {
			try {
				await updateMonitoringSettings({
					stalledDownloadTimeoutMinutes: values.timeout,
					stalledDownloadProgressTimeoutMinutes: values.progressTimeout,
					stalledDownloadProgressThreshold: values.threshold,
					stalledDownloadBlocklistHours: values.blocklistHours
				});
				stalledBaseline = { ...values };
				saveStalledBehaviorSuccess = true;
				setTimeout(() => (saveStalledBehaviorSuccess = false), 2000);
				toasts.success(m.toast_settings_stalledSettingsUpdated());
			} catch (error) {
				toasts.error(errorMessage(error));
			}
		}, 600);

		return () => clearTimeout(timer);
	});

	async function toggleImportRecovery(event: Event) {
		const input = event.currentTarget as HTMLInputElement;
		savingImportRecovery = true;
		try {
			await updateMonitoringSettings({ importRecoveryEnabled: input.checked });
			importRecovery = input.checked;
			toasts.success(m.toast_settings_importRecoveryUpdated());
		} catch (error) {
			// The page reports the error; show what is still in effect.
			input.checked = importRecovery;
			toasts.error(errorMessage(error));
		} finally {
			savingImportRecovery = false;
		}
	}
</script>

<SettingsSection
	title={m.settings_ia_tabHandling()}
	description={m.settings_ia_downloadHandlingDesc()}
>
	<div class="space-y-3">
		<div class="rounded-lg bg-base-200/50 p-3">
			<div class="mb-2 flex items-center gap-1.5">
				<Clock class="h-3.5 w-3.5 text-base-content/60" />
				<span class="text-xs font-semibold text-base-content/70">
					{m.downloadClientModal_stalledDownloads()}
				</span>
				<span class="badge badge-ghost badge-xs text-[10px]">
					{m.downloadClientModal_stalledGlobal()}
				</span>
			</div>
			<div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
				<div class="form-control min-w-0">
					<label class="label px-0 py-1" for="stalled-timeout-modal">
						<span class="label-text text-xs whitespace-nowrap">
							{m.downloadClientModal_stalledTimeout({ threshold: stalledThreshold })}
						</span>
					</label>
					<input
						id="stalled-timeout-modal"
						type="number"
						class="input-bordered input w-full input-sm"
						min="0"
						step="5"
						bind:value={stalledTimeout}
					/>
				</div>
				<div class="form-control min-w-0">
					<label class="label px-0 py-1" for="stalled-progress-timeout-modal">
						<span class="label-text text-xs whitespace-nowrap">
							{m.downloadClientModal_stalledProgressTimeout({ threshold: stalledThreshold })}
						</span>
					</label>
					<input
						id="stalled-progress-timeout-modal"
						type="number"
						class="input-bordered input w-full input-sm"
						min="0"
						step="60"
						bind:value={stalledProgressTimeout}
					/>
				</div>
				<div class="form-control min-w-0">
					<label class="label px-0 py-1" for="stalled-threshold-modal">
						<span class="label-text text-xs whitespace-nowrap">
							{m.downloadClientModal_stalledProgress()}
						</span>
					</label>
					<input
						id="stalled-threshold-modal"
						type="number"
						class="input-bordered input w-full input-sm"
						min="0"
						max="100"
						step="5"
						bind:value={stalledThreshold}
					/>
				</div>
				<div class="form-control min-w-0">
					<label class="label px-0 py-1" for="stalled-blocklist-modal">
						<span class="label-text text-xs whitespace-nowrap">
							{m.downloadClientModal_stalledBlocklist()}
						</span>
					</label>
					<input
						id="stalled-blocklist-modal"
						type="number"
						class="input-bordered input w-full input-sm"
						min="0"
						step="24"
						bind:value={stalledBlocklist}
					/>
				</div>
			</div>
			{#if saveStalledBehaviorSuccess}
				<p class="mt-1 flex items-center gap-1 text-xs text-success">
					<Check class="h-3 w-3" />
					{m.downloadClientModal_stalledSaved()}
				</p>
			{/if}
			<p class="mt-1 text-xs text-base-content/60">
				{#if stalledTimeout === 0 && stalledProgressTimeout === 0}
					{m.downloadClientModal_stalledDisabled()}
				{:else}
					{#if stalledTimeout === 0}
						{m.downloadClientModal_stalledLowTierOff({ threshold: stalledThreshold })}
					{:else}
						{m.downloadClientModal_stalledDescription({
							timeout: minutesLabel(stalledTimeout),
							threshold: stalledThreshold
						})}
					{/if}
					{#if stalledProgressTimeout === 0}
						{m.downloadClientModal_stalledProgressTierOff({ threshold: stalledThreshold })}
					{:else}
						{m.downloadClientModal_stalledProgressDescription({
							timeout: minutesLabel(stalledProgressTimeout),
							threshold: stalledThreshold
						})}
					{/if}
					{#if stalledBlocklist === 0}
						{m.downloadClientModal_stalledBlocklistPermanent()}
					{:else}
						{m.downloadClientModal_stalledBlocklistDescription({ hours: stalledBlocklist })}
					{/if}
				{/if}
			</p>
		</div>

		<div class="rounded-lg bg-base-200/50 p-3">
			<div class="mb-2 flex items-center gap-1.5">
				<Skull class="h-3.5 w-3.5 text-base-content/60" />
				<span class="text-xs font-semibold text-base-content/70">
					{m.downloadClientModal_deadTorrents()}
				</span>
				<span class="badge badge-ghost badge-xs text-[10px]">
					{m.downloadClientModal_stalledGlobal()}
				</span>
				<input
					type="checkbox"
					class="toggle ml-auto toggle-primary toggle-sm"
					aria-label={m.downloadClientModal_deadTorrentsEnabled()}
					bind:checked={deadTorrent.deadTorrentEnabled}
				/>
			</div>
			{#if deadTorrent.deadTorrentEnabled}
				<div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
					<div class="form-control min-w-0">
						<label class="label px-0 py-1" for="dead-no-progress-modal">
							<span class="label-text text-xs whitespace-nowrap">
								{m.downloadClientModal_deadNoProgress()}
							</span>
						</label>
						<input
							id="dead-no-progress-modal"
							type="number"
							class="input-bordered input w-full input-sm"
							min="0"
							step="30"
							bind:value={deadTorrent.deadTorrentNoProgressMinutes}
						/>
					</div>
					<div class="form-control min-w-0">
						<label class="label px-0 py-1" for="dead-metadata-modal">
							<span class="label-text text-xs whitespace-nowrap">
								{m.downloadClientModal_deadMetadata()}
							</span>
						</label>
						<input
							id="dead-metadata-modal"
							type="number"
							class="input-bordered input w-full input-sm"
							min="0"
							step="15"
							bind:value={deadTorrent.deadTorrentMetadataMinutes}
						/>
					</div>
					<div class="form-control min-w-0">
						<label class="label px-0 py-1" for="dead-grace-modal">
							<span class="label-text text-xs whitespace-nowrap">
								{m.downloadClientModal_deadGrace()}
							</span>
						</label>
						<input
							id="dead-grace-modal"
							type="number"
							class="input-bordered input w-full input-sm"
							min="0"
							step="15"
							bind:value={deadTorrent.deadTorrentGraceMinutes}
						/>
					</div>
					<div class="form-control min-w-0">
						<label class="label px-0 py-1" for="dead-strikes-modal">
							<span class="label-text text-xs whitespace-nowrap">
								{m.downloadClientModal_deadStrikes()}
							</span>
						</label>
						<input
							id="dead-strikes-modal"
							type="number"
							class="input-bordered input w-full input-sm"
							min="1"
							max="20"
							step="1"
							bind:value={deadTorrent.deadTorrentStrikes}
						/>
					</div>
					<div class="form-control min-w-0 sm:col-span-2">
						<label class="label px-0 py-1" for="dead-private-modal">
							<span class="label-text text-xs whitespace-nowrap">
								{m.downloadClientModal_deadPrivate()}
							</span>
						</label>
						<select
							id="dead-private-modal"
							class="select-bordered select w-full select-sm"
							bind:value={deadTorrent.deadTorrentPrivateAction}
						>
							<option value="warn">{m.downloadClientModal_deadPrivateWarn()}</option>
							<option value="remove">{m.downloadClientModal_deadPrivateRemove()}</option>
						</select>
					</div>
				</div>
			{/if}
			{#if saveDeadTorrentSuccess}
				<p class="mt-1 flex items-center gap-1 text-xs text-success">
					<Check class="h-3 w-3" />
					{m.downloadClientModal_stalledSaved()}
				</p>
			{/if}
			<p class="mt-1 text-xs text-base-content/60">
				{#if deadTorrent.deadTorrentEnabled}
					{m.downloadClientModal_deadDescription({
						noProgress: minutesLabel(deadTorrent.deadTorrentNoProgressMinutes ?? 0),
						metadata: minutesLabel(deadTorrent.deadTorrentMetadataMinutes ?? 0),
						strikes: deadTorrent.deadTorrentStrikes ?? 0,
						grace: minutesLabel(deadTorrent.deadTorrentGraceMinutes ?? 0)
					})}
				{:else}
					{m.downloadClientModal_deadDisabled()}
				{/if}
			</p>
		</div>

		<div class="rounded-lg bg-base-200/50 p-3">
			<div class="mb-2 flex items-center gap-1.5">
				<RefreshCw class="h-3.5 w-3.5 text-base-content/60" />
				<span class="text-xs font-semibold text-base-content/70">
					{m.downloadClientModal_importRecovery()}
				</span>
				<span class="badge badge-ghost badge-xs text-[10px]">
					{m.downloadClientModal_stalledGlobal()}
				</span>
				<input
					type="checkbox"
					class="toggle ml-auto toggle-primary toggle-sm"
					aria-label={m.downloadClientModal_importRecoveryEnabled()}
					checked={importRecovery}
					disabled={savingImportRecovery}
					onchange={toggleImportRecovery}
				/>
			</div>
			<p class="mt-1 text-xs text-base-content/60">
				{m.downloadClientModal_importRecoveryDescription()}
			</p>
		</div>
	</div>
</SettingsSection>
