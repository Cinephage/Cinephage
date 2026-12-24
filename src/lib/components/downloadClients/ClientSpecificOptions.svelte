<script lang="ts">
	import { Clock, Check, RefreshCw, Skull } from '@lucide/svelte';
	import type { DeadTorrentSettingsForm } from '#lib/api/monitoring.js';
	import type { DownloadClientDefinition } from '#lib/types/downloadClient.js';
	import NntpServerSettings from './forms/NntpServerSettings.svelte';
	import DownloadClientSettings from './forms/DownloadClientSettings.svelte';
	import * as m from '#lib/paraglide/messages.js';
	import { formatDuration } from '#lib/utils/format.js';

	interface Props {
		maxConnections: number;
		priority: number;
		movieCategory: string;
		tvCategory: string;
		musicCategory: string;
		recentPriority: 'normal' | 'high' | 'force';
		olderPriority: 'normal' | 'high' | 'force';
		initialState: 'start' | 'pause' | 'force';
		sequentialDownload: boolean;
		removeAfterImport: boolean;
		seedRatioLimit: string;
		seedTimeLimit: string;
		downloadPathLocal: string;
		downloadPathRemote: string;
		tempPathLocal: string;
		tempPathRemote: string;
		stalledTimeout: number;
		stalledProgressTimeout: number;
		stalledThreshold: number;
		stalledBlocklist: number;
		saveStalledBehaviorSuccess: boolean;
		deadTorrent: DeadTorrentSettingsForm;
		saveDeadTorrentSuccess: boolean;
		importRecoveryEnabled: boolean;
		onSaveImportRecovery: (enabled: boolean) => Promise<void>;
		isNntpServer: boolean;
		selectedDefinition: DownloadClientDefinition | null;
		usesApiKey: boolean;
		isMountModeClient: boolean;
		onBrowse: (field: 'downloadPathLocal' | 'tempPathLocal') => void;
	}

	let {
		maxConnections = $bindable(),
		priority = $bindable(),
		movieCategory = $bindable(),
		tvCategory = $bindable(),
		musicCategory = $bindable(),
		recentPriority = $bindable(),
		olderPriority = $bindable(),
		initialState = $bindable(),
		sequentialDownload = $bindable(),
		removeAfterImport = $bindable(),
		seedRatioLimit = $bindable(),
		seedTimeLimit = $bindable(),
		downloadPathLocal = $bindable(),
		downloadPathRemote = $bindable(),
		tempPathLocal = $bindable(),
		tempPathRemote = $bindable(),
		stalledTimeout = $bindable(),
		stalledProgressTimeout = $bindable(),
		stalledThreshold = $bindable(),
		stalledBlocklist = $bindable(),
		saveStalledBehaviorSuccess = $bindable(),
		deadTorrent = $bindable(),
		saveDeadTorrentSuccess,
		importRecoveryEnabled,
		onSaveImportRecovery,
		isNntpServer,
		selectedDefinition = null,
		usesApiKey,
		isMountModeClient,
		onBrowse
	}: Props = $props();

	const minutesLabel = (minutes: number) => formatDuration(minutes * 60_000);

	let savingImportRecovery = $state(false);

	async function toggleImportRecovery(event: Event) {
		const input = event.currentTarget as HTMLInputElement;
		savingImportRecovery = true;
		try {
			await onSaveImportRecovery(input.checked);
		} catch {
			// The page reports the error; show what is still in effect.
			input.checked = importRecoveryEnabled;
		} finally {
			savingImportRecovery = false;
		}
	}
</script>

{#if isNntpServer}
	<NntpServerSettings bind:maxConnections bind:priority />
{:else}
	<DownloadClientSettings
		section="categories"
		definition={selectedDefinition}
		bind:movieCategory
		bind:tvCategory
		bind:musicCategory
		bind:recentPriority
		bind:olderPriority
		bind:initialState
		bind:sequentialDownload
		bind:removeAfterImport
		bind:seedRatioLimit
		bind:seedTimeLimit
		bind:downloadPathLocal
		bind:downloadPathRemote
		bind:tempPathLocal
		bind:tempPathRemote
		isSabnzbd={usesApiKey}
		isMountMode={isMountModeClient}
		{onBrowse}
	/>
{/if}

<div class="rounded-lg bg-base-200/50 p-3">
	<div class="mb-2 flex items-center gap-1.5">
		<Clock class="h-3.5 w-3.5 text-base-content/50" />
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
	<p class="mt-1 text-xs text-base-content/50">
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

{#if !isNntpServer}
	<div class="rounded-lg bg-base-200/50 p-3">
		<div class="mb-2 flex items-center gap-1.5">
			<Skull class="h-3.5 w-3.5 text-base-content/50" />
			<span class="text-xs font-semibold text-base-content/70">
				{m.downloadClientModal_deadTorrents()}
			</span>
			<span class="badge badge-ghost badge-xs text-[10px]">
				{m.downloadClientModal_stalledGlobal()}
			</span>
			<input
				type="checkbox"
				class="toggle ml-auto toggle-sm"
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
		<p class="mt-1 text-xs text-base-content/50">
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
			<RefreshCw class="h-3.5 w-3.5 text-base-content/50" />
			<span class="text-xs font-semibold text-base-content/70">
				{m.downloadClientModal_importRecovery()}
			</span>
			<span class="badge badge-ghost badge-xs text-[10px]">
				{m.downloadClientModal_stalledGlobal()}
			</span>
			<input
				type="checkbox"
				class="toggle ml-auto toggle-sm"
				aria-label={m.downloadClientModal_importRecoveryEnabled()}
				checked={importRecoveryEnabled}
				disabled={savingImportRecovery}
				onchange={toggleImportRecovery}
			/>
		</div>
		<p class="mt-1 text-xs text-base-content/50">
			{m.downloadClientModal_importRecoveryDescription()}
		</p>
	</div>
{/if}
