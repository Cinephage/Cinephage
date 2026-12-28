<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import { withBase } from '#lib/paths.js';
	import {
		X,
		Download,
		Loader2,
		CheckCircle,
		XCircle,
		AlertCircle,
		WifiOff,
		RefreshCw,
		Settings,
		Trash2,
		ArrowLeft
	} from '@lucide/svelte';
	import { untrack } from 'svelte';
	import { SvelteSet } from 'svelte/reactivity';
	import ModalWrapper from '#lib/components/ui/modal/ModalWrapper.svelte';
	import { createIndexer, ApiError } from '#lib/api/index.js';
	import { getResponseErrorMessage } from '#lib/utils/http.js';
	import { refreshAll } from '$app/navigation';
	import { formatRelativeTime } from '#lib/components/activity/activity-display-utils.js';

	interface ProwlarrIndexer {
		id: number;
		name: string;
		enabled: boolean;
		protocol: 'torrent' | 'usenet';
		definitionId: 'prowlarr';
		baseUrl: string;
		privacy: string;
		alreadyImported: boolean;
	}

	interface StoredConnection {
		url: string;
		autoSync: boolean;
		syncIntervalHours: number;
		syncAddNew: boolean;
		useAggregateEndpoint: boolean;
		lastSyncAt: string | null;
		lastSyncResult: SyncResult | null;
		lastSyncError: string | null;
	}

	interface SyncResult {
		updated: number;
		removed: number;
		added: number;
		failed: number;
		errors: string[];
	}

	interface Props {
		open: boolean;
		storedConnection: StoredConnection | null;
		onClose: () => void;
	}

	let { open, storedConnection, onClose }: Props = $props();

	type Step = 'manage' | 'connect' | 'selectIndexers' | 'done';

	let step = $state<Step>('connect');
	let prowlarrUrl = $state('');
	let apiKey = $state('');
	let autoSync = $state(false);
	let syncIntervalHours = $state(24);
	let syncAddNew = $state(false);
	let connection = $state<StoredConnection | null>(null);

	// Re-initialize state only when the modal transitions to open.
	// storedConnection is read via untrack so mid-session refreshAll() calls
	// don't reset in-progress toggle changes.
	$effect(() => {
		if (open) {
			const conn = untrack(() => storedConnection);
			connection = conn;
			step = conn ? 'manage' : 'connect';
			prowlarrUrl = conn?.url ?? '';
			apiKey = '';
			autoSync = conn?.autoSync ?? false;
			syncIntervalHours = conn?.syncIntervalHours ?? 24;
			syncAddNew = conn?.syncAddNew ?? false;
			useAggregateEndpoint = conn?.useAggregateEndpoint ?? false;
			connectError = '';
			aggregateError = '';
			syncing = false;
			syncError = '';
			importing = false;
			doneResult = null;
			confirmingDelete = false;
			confirmingAggregateEnable = false;
			indexers = [];
			selected.clear();
			prowlarrIndexerCount = null;
			if (conn?.useAggregateEndpoint) {
				fetchProwlarrIndexerCount();
			}
		}
	});

	let connecting = $state(false);
	let connectError = $state('');

	let indexers = $state<ProwlarrIndexer[]>([]);
	let selected = new SvelteSet<number>();
	let importing = $state(false);

	let browsingIndexers = $state(false);

	let syncing = $state(false);
	let syncError = $state('');

	let doneResult = $state<{ type: 'import' | 'sync'; result: SyncResult } | null>(null);
	let confirmingDelete = $state(false);

	let savingSettings = $state(false);
	let saveSettingsTimer: ReturnType<typeof setTimeout> | null = null;

	let useAggregateEndpoint = $state(false);
	let togglingAggregate = $state(false);
	let aggregateError = $state('');
	let prowlarrIndexerCount = $state<number | null>(null);
	let confirmingAggregateEnable = $state(false);

	function scheduleSettingsSave() {
		if (!connection) return;
		if (saveSettingsTimer) clearTimeout(saveSettingsTimer);
		saveSettingsTimer = setTimeout(async () => {
			if (!connection) return;
			savingSettings = true;
			try {
				const res = await fetch(withBase('/api/indexers/prowlarr/connection'), {
					method: 'PUT',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ url: connection.url, autoSync, syncIntervalHours, syncAddNew })
				});
				if (res.ok) {
					await refreshAll();
				}
			} finally {
				savingSettings = false;
			}
		}, 400);
	}

	function isDuplicate(indexer: ProwlarrIndexer): boolean {
		return indexer.alreadyImported;
	}

	function handleClose() {
		onClose();
	}

	async function handleConnect() {
		connectError = '';
		connecting = true;
		try {
			const res = await fetch(withBase('/api/indexers/prowlarr/connection'), {
				method: 'PUT',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ url: prowlarrUrl, apiKey, autoSync, syncIntervalHours, syncAddNew })
			});
			const data = await res.json();
			if (!res.ok) {
				connectError = data.error ?? m.errors_prowlarrConnect();
				return;
			}

			// Fetch indexers for initial browse/import
			const indexerRes = await fetch(withBase('/api/indexers/prowlarr'), {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ url: prowlarrUrl, apiKey })
			});
			const indexerData = await indexerRes.json();
			if (!indexerRes.ok) {
				connectError = indexerData.error ?? m.errors_fetchIndexers();
				return;
			}

			indexers = indexerData.indexers as ProwlarrIndexer[];
			selected.clear();
			for (const i of indexers) {
				if (i.enabled && !isDuplicate(i)) selected.add(i.id);
			}
			connection = {
				url: prowlarrUrl,
				autoSync,
				syncIntervalHours,
				syncAddNew,
				useAggregateEndpoint: false,
				lastSyncAt: null,
				lastSyncResult: null,
				lastSyncError: null
			};
			step = 'selectIndexers';
		} catch {
			connectError = m.errors_prowlarrReachUrl();
		} finally {
			connecting = false;
		}
	}

	async function handleImport() {
		importing = true;
		const toImport = indexers.filter((i) => selected.has(i.id));
		const result: SyncResult = { updated: 0, added: 0, removed: 0, failed: 0, errors: [] };

		for (const indexer of toImport) {
			try {
				await createIndexer({
					name: indexer.name,
					definitionId: indexer.definitionId,
					baseUrl: indexer.baseUrl,
					alternateUrls: [],
					enabled: indexer.enabled,
					priority: 25,
					settings: {
						apikey: apiKey,
						indexerId: String(indexer.id),
						protocol: indexer.protocol,
						prowlarrEnabled: String(indexer.enabled)
					},
					enableAutomaticSearch: true,
					enableInteractiveSearch: true,
					minimumSeeders: 1,
					seedRatio: null,
					seedTime: null,
					packSeedTime: null,
					rejectDeadTorrents: true,
					rejectPasswordProtected: true,
					minimumCompletionPercentage: 95
				});
				result.added += 1;
			} catch (e) {
				const error =
					e instanceof ApiError
						? getResponseErrorMessage(e.response, m.activity_importFailed())
						: e instanceof Error
							? e.message
							: m.activity_importJobsCardUnknownError();
				result.failed += 1;
				result.errors.push(`${indexer.name}: ${String(error)}`);
			}
		}

		importing = false;
		doneResult = { type: 'import', result };
		step = 'done';
		await refreshAll();
	}

	async function browseAndImport() {
		browsingIndexers = true;
		connectError = '';
		try {
			const res = await fetch(withBase('/api/indexers/prowlarr/indexers'));
			const data = await res.json();
			if (!res.ok) {
				connectError = data.error ?? m.errors_fetchIndexers();
				return;
			}
			indexers = data.indexers as ProwlarrIndexer[];
			selected.clear();
			for (const i of indexers) {
				if (i.enabled && !isDuplicate(i)) selected.add(i.id);
			}
			step = 'selectIndexers';
		} catch {
			connectError = m.errors_prowlarrReach();
		} finally {
			browsingIndexers = false;
		}
	}

	async function handleSyncNow() {
		syncing = true;
		syncError = '';
		try {
			const res = await fetch(withBase('/api/indexers/prowlarr/sync'), { method: 'POST' });
			const data = await res.json();
			if (!res.ok) {
				syncError = data.error ?? m.status_sync_failed();
				return;
			}
			// Refresh connection metadata from server
			await refreshConnection();
			doneResult = { type: 'sync', result: data.result as SyncResult };
			step = 'done';
			await refreshAll();
		} catch {
			syncError = m.errors_prowlarrSync();
		} finally {
			syncing = false;
		}
	}

	async function handleDeleteConnection() {
		try {
			await fetch(withBase('/api/indexers/prowlarr/connection'), { method: 'DELETE' });
			connection = null;
			step = 'connect';
			prowlarrUrl = '';
			apiKey = '';
			autoSync = false;
			syncIntervalHours = 24;
			confirmingDelete = false;
			await refreshAll();
		} catch {
			// ignore
		}
	}

	async function refreshConnection() {
		try {
			const res = await fetch(withBase('/api/indexers/prowlarr/connection'));
			if (res.ok) {
				const data = await res.json();
				connection = data.connection as StoredConnection | null;
			}
		} catch {
			// ignore
		}
	}

	async function fetchProwlarrIndexerCount() {
		try {
			const res = await fetch(withBase('/api/indexers/prowlarr/indexers'));
			if (res.ok) {
				const data = await res.json();
				prowlarrIndexerCount = (data.indexers as ProwlarrIndexer[]).length;
			}
		} catch {
			// best-effort
		}
	}

	async function handleAggregateEnable() {
		togglingAggregate = true;
		aggregateError = '';
		confirmingAggregateEnable = false;
		try {
			const res = await fetch(withBase('/api/indexers/prowlarr/aggregate'), {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ enable: true })
			});
			const data = await res.json();
			if (!res.ok) {
				aggregateError = data.error ?? m.errors_enableAggregate();
				return;
			}
			useAggregateEndpoint = true;
			await refreshAll();
			await fetchProwlarrIndexerCount();
		} catch {
			aggregateError = m.errors_enableAggregate();
		} finally {
			togglingAggregate = false;
		}
	}

	async function handleAggregateDisable() {
		togglingAggregate = true;
		aggregateError = '';
		try {
			const res = await fetch(withBase('/api/indexers/prowlarr/aggregate'), {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ enable: false })
			});
			const data = await res.json();
			if (!res.ok) {
				aggregateError = data.error ?? m.errors_disableAggregate();
				return;
			}
			useAggregateEndpoint = false;
			prowlarrIndexerCount = null;
			await refreshAll();
			// Open the import screen so the user can re-add individual indexers
			await browseAndImport();
		} catch {
			aggregateError = m.errors_disableAggregate();
		} finally {
			togglingAggregate = false;
		}
	}

	function toggleAll(checked: boolean) {
		selected.clear();
		if (checked) {
			for (const i of indexers) {
				if (!isDuplicate(i)) selected.add(i.id);
			}
		}
	}

	function toggleOne(id: number, checked: boolean) {
		if (checked) selected.add(id);
		else selected.delete(id);
	}

	const selectableIds = $derived(indexers.filter((i) => !isDuplicate(i)).map((i) => i.id));
	const allSelected = $derived(
		selectableIds.length > 0 && selectableIds.every((id) => selected.has(id))
	);
	const someSelected = $derived(selected.size > 0 && !allSelected);

	const stepTitle = $derived(
		step === 'manage'
			? m.settings_indexers_manager_connection({ manager: 'Prowlarr' })
			: step === 'selectIndexers'
				? m.settings_indexers_manager_select()
				: step === 'done'
					? m.library_movies_done()
					: connection
						? m.settings_indexers_manager_change()
						: m.settings_indexers_manager_connectTo({ manager: 'Prowlarr' })
	);
</script>

<ModalWrapper {open} onClose={handleClose} maxWidth="lg" flexContent>
	<!-- Header -->
	<div class="flex shrink-0 items-center justify-between border-b border-base-300 px-6 py-4">
		<div class="flex items-center gap-2">
			{#if step === 'selectIndexers'}
				<button
					type="button"
					class="btn -ml-1 btn-square btn-ghost btn-xs"
					onclick={() => (step = connection ? 'manage' : 'connect')}
					aria-label={m.action_back()}
				>
					<ArrowLeft class="h-4 w-4" />
				</button>
			{/if}
			<Download class="h-5 w-5 text-primary" />
			<h2 class="text-lg font-semibold">{stepTitle}</h2>
		</div>
		<button type="button" class="btn btn-square btn-ghost btn-sm" onclick={handleClose}>
			<X class="h-4 w-4" />
		</button>
	</div>

	<!-- Step: Connect / Change Connection -->
	{#if step === 'connect'}
		<div class="flex-1 space-y-4 overflow-y-auto p-6">
			<p class="text-sm text-base-content/70">
				{connection
					? m.settings_indexers_manager_newDetails()
					: m.settings_indexers_manager_prowlarrIntro()}
			</p>
			<div class="form-control">
				<label class="label" for="prowlarr-url">
					<span class="label-text">{m.settings_indexers_manager_url({ manager: 'Prowlarr' })}</span>
				</label>
				<input
					id="prowlarr-url"
					type="url"
					class="input-bordered input w-full"
					placeholder="http://localhost:9696"
					bind:value={prowlarrUrl}
					disabled={connecting}
				/>
			</div>
			<div class="form-control">
				<label class="label" for="prowlarr-key">
					<span class="label-text">{m.auth_apiKey_label()}</span>
				</label>
				<input
					id="prowlarr-key"
					type="password"
					class="input-bordered input w-full font-mono"
					placeholder={m.settings_indexers_manager_apiKeyPlaceholder({ manager: 'Prowlarr' })}
					bind:value={apiKey}
					disabled={connecting}
					onkeydown={(e) => e.key === 'Enter' && prowlarrUrl && apiKey && handleConnect()}
				/>
				<p class="mt-1 text-xs text-base-content/60">
					{m.settings_indexers_manager_prowlarrKeyHint()}
				</p>
			</div>
			<div class="divider my-2 text-xs text-base-content/50">
				{m.settings_indexers_manager_autoSync()}
			</div>
			<div class="flex items-center justify-between">
				<div>
					<p class="text-sm font-medium">{m.settings_indexers_manager_automaticSync()}</p>
					<p class="text-xs text-base-content/60">
						{m.settings_indexers_manager_automaticSyncDesc()}
					</p>
				</div>
				<input type="checkbox" class="toggle toggle-primary toggle-sm" bind:checked={autoSync} />
			</div>
			{#if autoSync}
				<div class="form-control">
					<label class="label py-1" for="sync-interval">
						<span class="label-text text-sm">{m.settings_indexers_manager_interval()}</span>
					</label>
					<select
						id="sync-interval"
						class="select-bordered select select-sm"
						bind:value={syncIntervalHours}
					>
						<option value={6}>{m.smartlists_settings_every6Hours()}</option>
						<option value={12}>{m.smartlists_settings_every12Hours()}</option>
						<option value={24}>{m.settings_indexers_manager_dailyRecommended()}</option>
						<option value={48}>{m.smartlists_settings_every2Days()}</option>
						<option value={168}>{m.smartlists_settings_weekly()}</option>
					</select>
				</div>
			{/if}
			<div class="flex items-center justify-between">
				<div>
					<p class="text-sm font-medium">{m.settings_indexers_manager_importNew()}</p>
					<p class="text-xs text-base-content/60">
						{m.settings_indexers_manager_importNewDesc({ manager: 'Prowlarr' })}
					</p>
				</div>
				<input type="checkbox" class="toggle toggle-primary toggle-sm" bind:checked={syncAddNew} />
			</div>
			{#if connectError}
				<div class="alert py-2 text-sm alert-error">{connectError}</div>
			{/if}
		</div>
		<div class="flex shrink-0 justify-between gap-2 border-t border-base-300 px-6 py-4">
			<button type="button" class="btn btn-ghost btn-sm" onclick={handleClose}>
				{m.action_cancel()}
			</button>
			<button
				type="button"
				class="btn btn-primary btn-sm"
				onclick={handleConnect}
				disabled={!prowlarrUrl || !apiKey || connecting}
			>
				{#if connecting}
					<Loader2 class="h-4 w-4 animate-spin" />
					{m.common_connecting()}
				{:else}
					{m.action_connect()}
				{/if}
			</button>
		</div>

		<!-- Step: Manage existing connection -->
	{:else if step === 'manage'}
		<div class="flex-1 space-y-4 overflow-y-auto p-6">
			<div
				class="space-y-2 rounded-box p-4 {connection?.lastSyncError
					? 'border border-warning/30 bg-warning/5'
					: 'bg-base-200/60'}"
			>
				<div class="flex items-start justify-between gap-4">
					<div class="min-w-0">
						<p class="text-xs font-semibold tracking-wide text-base-content/50 uppercase">
							{m.settings_indexers_manager_connectedTo()}
						</p>
						<p class="mt-0.5 truncate text-sm font-medium">{connection?.url}</p>
					</div>
					{#if connection?.lastSyncError}
						<WifiOff class="mt-0.5 h-5 w-5 shrink-0 text-warning" />
					{:else}
						<CheckCircle class="mt-0.5 h-5 w-5 shrink-0 text-success" />
					{/if}
				</div>
				{#if connection?.lastSyncError}
					<p class="text-xs text-warning">{connection.lastSyncError}</p>
				{/if}
				<div class="flex flex-wrap items-center gap-x-4 gap-y-1 pt-1 text-xs text-base-content/60">
					<span>
						{m.settings_indexers_manager_lastSynced({
							time: formatRelativeTime(connection?.lastSyncAt ?? null)
						})}
					</span>
					{#if connection?.lastSyncResult && !connection?.lastSyncError}
						{const r = $derived(connection.lastSyncResult)}
						{#if r.failed > 0}
							<span class="flex items-center gap-1 text-warning">
								<AlertCircle class="h-3.5 w-3.5" />
								{m.settings_indexers_manager_updatedRemoved({
									updated: r.updated,
									removed: r.removed
								})}{r.added > 0
									? ` · ${m.settings_indexers_manager_added({ count: r.added })}`
									: ''} ·
								{m.settings_indexers_manager_failed({ count: r.failed })}
							</span>
						{:else}
							<span>
								{m.settings_indexers_manager_updatedRemoved({
									updated: r.updated,
									removed: r.removed
								})}{r.added > 0
									? ` · ${m.settings_indexers_manager_added({ count: r.added })}`
									: ''}
							</span>
						{/if}
					{/if}
				</div>
			</div>

			<div class="flex items-center justify-between">
				<div>
					<p class="text-sm font-medium">{m.settings_indexers_manager_syncNow()}</p>
					<p class="text-xs text-base-content/60">{m.settings_indexers_manager_syncNowDesc()}</p>
				</div>
				<button
					type="button"
					class="btn gap-1.5 btn-primary btn-sm"
					onclick={handleSyncNow}
					disabled={syncing}
				>
					{#if syncing}
						<Loader2 class="h-4 w-4 animate-spin" />
						{m.livetv_accountTable_syncingStatus()}
					{:else}
						<RefreshCw class="h-4 w-4" />
						{m.action_sync()}
					{/if}
				</button>
			</div>

			{#if syncError}
				<div class="alert py-2 text-sm alert-error">{syncError}</div>
			{/if}

			<div class="divider my-1 text-xs text-base-content/50">
				{m.settings_indexers_manager_autoSyncSettings()}
			</div>

			<div class="flex items-center justify-between">
				<div>
					<p class="text-sm font-medium">{m.settings_indexers_manager_automaticSync()}</p>
					<p class="text-xs text-base-content/60">{m.settings_indexers_manager_keepInSync()}</p>
				</div>
				<input
					type="checkbox"
					class="toggle toggle-primary toggle-sm"
					checked={autoSync}
					onchange={(e) => {
						autoSync = (e.currentTarget as HTMLInputElement).checked;
						scheduleSettingsSave();
					}}
				/>
			</div>
			{#if autoSync}
				<div class="form-control">
					<label class="label py-1" for="manage-sync-interval">
						<span class="label-text text-sm">{m.settings_indexers_manager_interval()}</span>
					</label>
					<select
						id="manage-sync-interval"
						class="select-bordered select select-sm"
						value={syncIntervalHours}
						onchange={(e) => {
							syncIntervalHours = Number((e.currentTarget as HTMLSelectElement).value);
							scheduleSettingsSave();
						}}
					>
						<option value={6}>{m.smartlists_settings_every6Hours()}</option>
						<option value={12}>{m.smartlists_settings_every12Hours()}</option>
						<option value={24}>{m.settings_indexers_manager_dailyRecommended()}</option>
						<option value={48}>{m.smartlists_settings_every2Days()}</option>
						<option value={168}>{m.smartlists_settings_weekly()}</option>
					</select>
				</div>
			{/if}

			{#if !useAggregateEndpoint}
				<div class="flex items-center justify-between">
					<div>
						<p class="text-sm font-medium">{m.settings_indexers_manager_importNew()}</p>
						<p class="text-xs text-base-content/60">
							{m.settings_indexers_manager_importNewDesc({ manager: 'Prowlarr' })}
						</p>
					</div>
					<input
						type="checkbox"
						class="toggle toggle-primary toggle-sm"
						checked={syncAddNew}
						onchange={(e) => {
							syncAddNew = (e.currentTarget as HTMLInputElement).checked;
							scheduleSettingsSave();
						}}
					/>
				</div>
			{/if}

			<div class="divider my-1 text-xs text-base-content/50">
				{m.settings_indexers_manager_searchMode()}
			</div>

			<div class="flex items-start justify-between gap-4">
				<div>
					<p class="text-sm font-medium">{m.settings_indexers_manager_aggregate()}</p>
					<p class="text-xs text-base-content/60">
						{m.settings_indexers_manager_aggregateDesc()}
					</p>
				</div>
				<input
					type="checkbox"
					class="toggle shrink-0 toggle-primary toggle-sm"
					checked={useAggregateEndpoint}
					disabled={togglingAggregate}
					onchange={(e) => {
						const checked = (e.currentTarget as HTMLInputElement).checked;
						if (checked) {
							confirmingAggregateEnable = true;
						} else {
							handleAggregateDisable();
						}
					}}
				/>
			</div>

			{#if useAggregateEndpoint && prowlarrIndexerCount !== null}
				<div class="rounded-box bg-base-200/60 px-3 py-2 text-xs text-base-content/60">
					{m.settings_indexers_manager_searchingAcross({ count: prowlarrIndexerCount })}
				</div>
			{/if}

			{#if confirmingAggregateEnable}
				<div class="space-y-2 rounded-box border border-warning/30 bg-warning/5 p-3">
					<p class="text-sm font-medium text-warning">
						{m.settings_indexers_manager_switchConfirm()}
					</p>
					<p class="text-xs text-base-content/70">
						{m.settings_indexers_manager_switchConfirmDesc()}
					</p>
					<div class="flex gap-2 pt-1">
						<button
							type="button"
							class="btn btn-warning btn-xs"
							disabled={togglingAggregate}
							onclick={handleAggregateEnable}
						>
							{#if togglingAggregate}
								<Loader2 class="h-3.5 w-3.5 animate-spin" />
							{/if}
							{m.settings_indexers_manager_switchYes()}
						</button>
						<button
							type="button"
							class="btn btn-ghost btn-xs"
							onclick={() => (confirmingAggregateEnable = false)}
						>
							{m.action_cancel()}
						</button>
					</div>
				</div>
			{/if}

			{#if aggregateError}
				<div class="alert py-2 text-sm alert-error">{aggregateError}</div>
			{/if}

			{#if connectError}
				<div class="alert py-2 text-sm alert-error">{connectError}</div>
			{/if}

			<div class="divider my-1"></div>

			{#if confirmingDelete}
				<div class="space-y-2 rounded-box border border-error/30 bg-error/5 p-3">
					<p class="text-sm font-medium text-error">
						{m.settings_indexers_manager_deleteConfirm()}
					</p>
					<p class="text-xs text-base-content/70">
						{m.settings_indexers_manager_deleteConfirmDesc()}
					</p>
					<div class="flex gap-2 pt-1">
						<button type="button" class="btn btn-error btn-xs" onclick={handleDeleteConnection}>
							<Trash2 class="h-3.5 w-3.5" />
							{m.settings_indexers_manager_deleteYes()}
						</button>
						<button
							type="button"
							class="btn btn-ghost btn-xs"
							onclick={() => (confirmingDelete = false)}
						>
							{m.action_cancel()}
						</button>
					</div>
				</div>
			{:else}
				<div class="flex items-center justify-between">
					<button
						type="button"
						class="btn gap-1.5 btn-ghost text-base-content/60 btn-sm"
						onclick={() => {
							prowlarrUrl = connection?.url ?? '';
							apiKey = '';
							connectError = '';
							step = 'connect';
						}}
					>
						<Settings class="h-4 w-4" />
						{m.settings_indexers_manager_change()}
					</button>
					<button
						type="button"
						class="btn gap-1.5 btn-ghost text-error/70 btn-sm"
						onclick={() => (confirmingDelete = true)}
					>
						<Trash2 class="h-4 w-4" />
						{m.settings_indexers_manager_delete()}
					</button>
				</div>
			{/if}
		</div>
		<div class="flex shrink-0 justify-between gap-2 border-t border-base-300 px-6 py-4">
			<div
				class="tooltip"
				data-tip={useAggregateEndpoint ? m.settings_indexers_manager_disableAggregateFirst() : ''}
			>
				<button
					type="button"
					class="btn gap-1.5 btn-ghost btn-sm"
					disabled={browsingIndexers || useAggregateEndpoint}
					onclick={browseAndImport}
				>
					{#if browsingIndexers}
						<Loader2 class="h-4 w-4 animate-spin" />
						{m.common_loading()}
					{:else}
						<Download class="h-4 w-4" />
						{m.settings_indexers_manager_browse()}
					{/if}
				</button>
			</div>
			<button type="button" class="btn btn-primary btn-sm" onclick={handleClose}>
				{#if savingSettings}
					<Loader2 class="h-4 w-4 animate-spin" />
				{/if}
				{m.action_close()}
			</button>
		</div>

		<!-- Step: Browse / select indexers for manual import -->
	{:else if step === 'selectIndexers'}
		{#if indexers.length === 0}
			<div class="flex flex-col items-center justify-center gap-3 p-10">
				<Loader2 class="h-6 w-6 animate-spin text-base-content/40" />
				<p class="text-sm text-base-content/60">
					{m.settings_indexers_manager_loading({ manager: 'Prowlarr' })}
				</p>
			</div>
		{:else}
			<div class="flex min-h-0 flex-1 flex-col overflow-hidden">
				<div class="shrink-0 border-b border-base-300 px-6 py-3">
					<p class="text-sm text-base-content/70">
						{m.settings_indexers_manager_foundSelected({
							count: indexers.length,
							selected: selected.size
						})}
					</p>
				</div>
				<div class="flex-1 overflow-y-auto">
					<div class="flex items-center gap-3 border-b border-base-300 bg-base-200/40 px-4 py-2.5">
						<input
							type="checkbox"
							class="checkbox checkbox-sm checkbox-primary"
							checked={allSelected}
							indeterminate={someSelected}
							onchange={(e) => toggleAll((e.target as HTMLInputElement).checked)}
						/>
						<span class="text-sm font-medium">{m.activity_searches_selectAll()}</span>
					</div>
					{#each indexers as indexer (indexer.id)}
						{const duplicate = $derived(isDuplicate(indexer))}
						<label
							class="flex cursor-pointer items-center gap-3 border-b border-base-300/40 px-4 py-3 last:border-0 hover:bg-base-200/40 {duplicate
								? 'opacity-50'
								: ''}"
						>
							<input
								type="checkbox"
								class="checkbox shrink-0 checkbox-sm checkbox-primary"
								checked={selected.has(indexer.id)}
								disabled={duplicate}
								onchange={(e) => toggleOne(indexer.id, (e.target as HTMLInputElement).checked)}
							/>
							<div class="min-w-0 flex-1">
								<div class="flex flex-wrap items-center gap-1.5">
									<span class="text-sm font-medium">{indexer.name}</span>
									{#if duplicate}
										<span class="badge badge-ghost badge-xs">
											{m.settings_indexers_manager_alreadyAdded()}
										</span>
									{/if}
									{#if !indexer.enabled}
										<span class="badge badge-xs badge-warning">
											{m.settings_indexers_manager_disabledInProwlarr()}
										</span>
									{/if}
								</div>
								<div class="mt-0.5 text-xs text-base-content/50">
									{indexer.protocol === 'torrent' ? 'Torznab' : 'Newznab'} · {indexer.privacy}
								</div>
							</div>
						</label>
					{/each}
				</div>
			</div>
			<div class="flex shrink-0 justify-between gap-2 border-t border-base-300 px-6 py-4">
				<button
					type="button"
					class="btn btn-ghost btn-sm"
					onclick={() => (step = connection ? 'manage' : 'connect')}
				>
					{m.action_back()}
				</button>
				<button
					type="button"
					class="btn btn-primary btn-sm"
					onclick={handleImport}
					disabled={selected.size === 0 || importing}
				>
					{#if importing}
						<Loader2 class="h-4 w-4 animate-spin" />
						{m.library_import_importing()}
					{:else}
						{m.settings_indexers_manager_importCount({ count: selected.size })}
					{/if}
				</button>
			</div>
		{/if}

		<!-- Step: Done -->
	{:else if step === 'done' && doneResult}
		{const { result } = $derived(doneResult)}
		<div class="flex-1 space-y-4 overflow-y-auto p-6">
			<div class="flex items-start gap-2">
				{#if result.failed === 0}
					<CheckCircle class="mt-0.5 h-5 w-5 shrink-0 text-success" />
					<div>
						<p class="text-sm font-medium">
							{doneResult.type === 'sync'
								? m.settings_indexers_manager_syncComplete()
								: m.toast_library_import_importComplete()}
						</p>
						<p class="mt-0.5 text-sm text-base-content/70">
							{#if doneResult.type === 'sync'}
								{m.settings_indexers_manager_updatedRemoved({
									updated: result.updated,
									removed: result.removed
								})}{result.added > 0
									? ` · ${m.settings_indexers_manager_added({ count: result.added })}`
									: ''}
							{:else}
								{m.settings_indexers_manager_importedCount({ count: result.added })}
							{/if}
						</p>
					</div>
				{:else if result.updated === 0 && result.added === 0 && result.removed === 0}
					<XCircle class="mt-0.5 h-5 w-5 shrink-0 text-error" />
					<p class="text-sm font-medium">
						{m.settings_indexers_manager_allFailed({ count: result.failed })}
					</p>
				{:else}
					<AlertCircle class="mt-0.5 h-5 w-5 shrink-0 text-warning" />
					<div>
						<p class="text-sm font-medium">{m.settings_indexers_manager_withErrors()}</p>
						<p class="mt-0.5 text-sm text-base-content/70">
							{m.settings_indexers_manager_updatedRemoved({
								updated: result.updated,
								removed: result.removed
							})}{result.added > 0
								? ` · ${m.settings_indexers_manager_added({ count: result.added })}`
								: ''} · {m.settings_indexers_manager_failed({ count: result.failed })}
						</p>
					</div>
				{/if}
			</div>
			{#if result.errors.length > 0}
				<div class="space-y-1.5">
					{#each result.errors as error (error)}
						<div class="flex items-start gap-2 text-sm text-error">
							<XCircle class="mt-0.5 h-4 w-4 shrink-0" />
							<span>{error}</span>
						</div>
					{/each}
				</div>
			{/if}
		</div>
		<div class="flex shrink-0 justify-end border-t border-base-300 px-6 py-4">
			<button type="button" class="btn btn-primary btn-sm" onclick={handleClose}>
				{m.settings_indexers_done()}
			</button>
		</div>
	{/if}
</ModalWrapper>
