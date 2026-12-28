<script lang="ts">
	import { goto, refreshAll } from '$app/navigation';
	import {
		Bell,
		CheckCircle2,
		Clock,
		HardDrive,
		Loader2,
		Pencil,
		Plus,
		Send,
		Trash2,
		XCircle
	} from '@lucide/svelte';
	import type { PageData } from './$types';
	import { SettingsPage } from '#lib/components/ui/settings/index.js';
	import MailServerSection from '#lib/components/settings/MailServerSection.svelte';
	import { ConfirmationModal } from '#lib/components/ui/modal/index.js';
	import NotificationConnectionModal from '#lib/components/notifications/NotificationConnectionModal.svelte';
	import { eventLabel, formatTime, statusOf } from '#lib/components/notifications/labels.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import * as m from '#lib/paraglide/messages.js';
	import {
		instanceNotifications,
		retryNotificationDelivery,
		updateNotificationSettings,
		type NotificationDelivery
	} from '#lib/api/notifications.js';

	let { data }: { data: PageData } = $props();

	/** Row shape as the load returns it: the page never re-declares a parallel type. */
	type Connection = PageData['connections'][number];

	function providerLabel(id: string): string {
		return data.providers.find((provider) => provider.id === id)?.label ?? id;
	}

	let modalOpen = $state(false);
	let editing = $state<Connection | null>(null);
	let testingId = $state<string | null>(null);
	let deleteTarget = $state<Connection | null>(null);
	let deleting = $state(false);
	let togglingId = $state<string | null>(null);
	let retryingId = $state<string | null>(null);
	let filterConnection = $state('');
	let lowDiskThreshold = $state<number | null>(null);
	let savingThreshold = $state(false);
	let thresholdError = $state<string | null>(null);

	$effect(() => {
		lowDiskThreshold = data.lowDiskThresholdGb;
	});

	async function saveThreshold() {
		const value = lowDiskThreshold;
		if (value === null || !Number.isFinite(value) || value < 0) {
			thresholdError = m.notifications_lowDiskInvalid();
			return;
		}
		thresholdError = null;
		savingThreshold = true;
		try {
			await updateNotificationSettings({ lowDiskThresholdGb: value });
			toasts.success(m.notifications_lowDiskSaved());
			await refreshAll();
		} catch (error) {
			toasts.error(error instanceof Error ? error.message : String(error));
		} finally {
			savingThreshold = false;
		}
	}

	// The filter lives in the URL (?connection=…), so a back/forward navigation
	// or a reload must move the select with it.
	$effect(() => {
		filterConnection = data.selectedConnectionId ?? '';
	});

	function openAdd() {
		editing = null;
		modalOpen = true;
	}

	function openEdit(connection: Connection) {
		editing = connection;
		modalOpen = true;
	}

	async function toggleEnabled(connection: Connection) {
		togglingId = connection.id;
		try {
			await instanceNotifications.update(connection.id, { enabled: !connection.enabled });
			toasts.success(
				connection.enabled
					? m.notifications_disabledToast({ name: connection.name })
					: m.notifications_enabledToast({ name: connection.name })
			);
			await refreshAll();
		} catch (error) {
			toasts.error(error instanceof Error ? error.message : String(error));
		} finally {
			togglingId = null;
		}
	}

	async function retryDelivery(delivery: NotificationDelivery) {
		retryingId = delivery.id;
		try {
			const result = await retryNotificationDelivery(delivery.id);
			if (result.ok) toasts.success(m.notifications_retrySuccess());
			else
				toasts.error(
					m.notifications_retryFailed({ error: result.error ?? m.notifications_deliveryFailed() })
				);
			await refreshAll();
		} catch (error) {
			toasts.error(error instanceof Error ? error.message : String(error));
		} finally {
			retryingId = null;
		}
	}

	function changeFilter(value: string) {
		filterConnection = value;
		const url = new URL(window.location.href);
		if (value) url.searchParams.set('connection', value);
		else url.searchParams.delete('connection');
		void goto(url.pathname + url.search, {
			replaceState: true,
			invalidateAll: true
		});
	}

	async function runTest(connection: Connection) {
		testingId = connection.id;
		try {
			const result = await instanceNotifications.test(connection.id);
			if (result.ok) toasts.success(m.notifications_testSuccess({ name: connection.name }));
			else toasts.error(result.error ?? m.notifications_testFailed({ name: connection.name }));
			await refreshAll();
		} catch (error) {
			toasts.error(error instanceof Error ? error.message : String(error));
		} finally {
			testingId = null;
		}
	}

	async function confirmDelete() {
		if (!deleteTarget) return;
		deleting = true;
		try {
			await instanceNotifications.remove(deleteTarget.id);
			deleteTarget = null;
			toasts.success(m.notifications_deleted());
			await refreshAll();
		} catch (error) {
			toasts.error(error instanceof Error ? error.message : String(error));
		} finally {
			deleting = false;
		}
	}
</script>

<SettingsPage title={m.notifications_title()} subtitle={m.notifications_subtitle()}>
	{#snippet actions()}
		<button class="btn gap-1.5 btn-primary btn-sm" onclick={openAdd}>
			<Plus class="h-4 w-4" />
			{m.notifications_addConnection()}
		</button>
	{/snippet}

	<MailServerSection
		mailServer={data.mailServer}
		resetLinkReady={data.resetLinkReady}
		adminEmail={data.adminEmail}
	/>

	<div class="card border border-base-300 bg-base-100">
		<div class="card-body p-0">
			{#if data.connections.length === 0}
				<div class="flex flex-col items-center gap-2 px-6 py-12 text-center">
					<Bell class="h-8 w-8 text-base-content/30" />
					<p class="font-medium">{m.notifications_empty()}</p>
					<p class="max-w-md text-sm text-base-content/60">{m.notifications_emptyHint()}</p>
					<button class="btn mt-2 gap-1.5 btn-primary btn-sm" onclick={openAdd}>
						<Plus class="h-4 w-4" />
						{m.notifications_addConnection()}
					</button>
				</div>
			{:else}
				<div class="overflow-x-auto">
					<table class="table table-sm">
						<thead>
							<tr>
								<th class="w-12"><span class="sr-only">{m.notifications_fieldEnabled()}</span></th>
								<th>{m.notifications_colName()}</th>
								<th>{m.notifications_colProvider()}</th>
								<th class="hidden md:table-cell">{m.notifications_colEvents()}</th>
								<th>{m.notifications_colStatus()}</th>
								<th class="text-right">{m.notifications_colActions()}</th>
							</tr>
						</thead>
						<tbody>
							{#each data.connections as connection (connection.id)}
								{const status = $derived(statusOf(connection))}
								<tr>
									<td>
										<input
											type="checkbox"
											class="toggle toggle-primary toggle-sm"
											checked={connection.enabled}
											disabled={togglingId === connection.id}
											aria-label={m.notifications_fieldEnabled()}
											onchange={() => toggleEnabled(connection)}
										/>
									</td>
									<td>
										<div class="font-medium">{connection.name}</div>
										{#if status.detail}
											<div
												class="max-w-xs truncate text-xs text-base-content/60"
												title={status.detail}
											>
												{status.detail}
											</div>
										{/if}
									</td>
									<td>
										<span class="badge badge-ghost badge-sm">
											{providerLabel(connection.provider)}
										</span>
									</td>
									<td class="hidden md:table-cell">
										{#if connection.events.includes('*')}
											<span class="badge badge-outline badge-sm">
												{m.notifications_allEvents()}
											</span>
										{:else}
											<div class="flex flex-wrap gap-1">
												{#each connection.events as event (event)}
													<span class="badge badge-ghost badge-sm">{eventLabel(event)}</span>
												{/each}
											</div>
										{/if}
									</td>
									<td>
										<span class="badge badge-sm {status.cls}">{status.label}</span>
									</td>
									<td class="text-right">
										<div class="flex justify-end gap-1">
											<button
												class="btn gap-1 btn-ghost btn-xs"
												disabled={testingId === connection.id}
												onclick={() => runTest(connection)}
												title={m.notifications_actionTest()}
											>
												{#if testingId === connection.id}
													<Loader2 class="h-3.5 w-3.5 animate-spin" />
												{:else}
													<Send class="h-3.5 w-3.5" />
												{/if}
												<span class="hidden sm:inline">{m.notifications_actionTest()}</span>
											</button>
											<button
												class="btn gap-1 btn-ghost btn-xs"
												onclick={() => openEdit(connection)}
												title={m.action_edit()}
											>
												<Pencil class="h-3.5 w-3.5" />
												<span class="hidden sm:inline">{m.action_edit()}</span>
											</button>
											<button
												class="btn btn-ghost text-error btn-xs"
												onclick={() => (deleteTarget = connection)}
												title={m.action_delete()}
											>
												<Trash2 class="h-3.5 w-3.5" />
											</button>
										</div>
									</td>
								</tr>
							{/each}
						</tbody>
					</table>
				</div>
			{/if}
		</div>
	</div>

	<div class="card border border-base-300 bg-base-100">
		<div class="card-body gap-3">
			<div class="flex items-center gap-2">
				<HardDrive class="h-4 w-4 text-base-content/60" />
				<h2 class="font-semibold">{m.notifications_lowDiskTitle()}</h2>
			</div>
			<p class="text-sm text-base-content/60">{m.notifications_lowDiskHelp()}</p>
			<form
				class="flex flex-wrap items-end gap-2"
				onsubmit={(event) => {
					event.preventDefault();
					void saveThreshold();
				}}
			>
				<label class="form-control w-40">
					<span class="label-text mb-1 text-xs">{m.notifications_lowDiskThreshold()}</span>
					<input
						type="number"
						min="0"
						step="1"
						class={['input-bordered input input-sm', { 'input-error': thresholdError !== null }]}
						bind:value={lowDiskThreshold}
					/>
				</label>
				<button type="submit" class="btn btn-primary btn-sm" disabled={savingThreshold}>
					{#if savingThreshold}<Loader2 class="h-4 w-4 animate-spin" />{/if}
					{m.notifications_lowDiskSave()}
				</button>
			</form>
			{#if thresholdError}
				<p class="text-xs text-error">{thresholdError}</p>
			{/if}
		</div>
	</div>

	<div class="card border border-base-300 bg-base-100">
		<div class="card-body gap-3">
			<div class="flex flex-wrap items-center justify-between gap-2">
				<div class="flex items-center gap-2">
					<Clock class="h-4 w-4 text-base-content/60" />
					<h2 class="font-semibold">{m.notifications_recentDeliveries()}</h2>
				</div>
				{#if data.connections.length > 1}
					<select
						class="select-bordered select w-56 select-xs"
						aria-label={m.notifications_filterLabel()}
						value={filterConnection}
						onchange={(event) => changeFilter((event.currentTarget as HTMLSelectElement).value)}
					>
						<option value="">{m.notifications_filterAll()}</option>
						{#each data.connections as connection (connection.id)}
							<option value={connection.id}>{connection.name}</option>
						{/each}
					</select>
				{/if}
			</div>
			{#if data.deliveries.length === 0}
				<p class="text-sm text-base-content/60">{m.notifications_deliveriesEmpty()}</p>
			{:else}
				<div class="overflow-x-auto">
					<table class="table table-xs">
						<thead>
							<tr>
								<th>{m.notifications_colWhen()}</th>
								<th>{m.notifications_colName()}</th>
								<th>{m.notifications_colEvent()}</th>
								<th>{m.notifications_colResult()}</th>
							</tr>
						</thead>
						<tbody>
							{#each data.deliveries as delivery (delivery.id)}
								<tr>
									<td class="whitespace-nowrap text-base-content/70">
										{formatTime(delivery.createdAt)}
									</td>
									<td>
										{delivery.connectionName ?? '-'}
										<span class="text-xs text-base-content/60">
											{delivery.connectionProvider ?? ''}
										</span>
									</td>
									<td>{eventLabel(delivery.event)}</td>
									<td>
										{#if delivery.ok}
											<span class="inline-flex items-center gap-1 text-success">
												<CheckCircle2 class="h-3.5 w-3.5" />
												{m.notifications_deliveryOk()}
												{#if delivery.durationMs !== null}
													<span class="text-base-content/60">{delivery.durationMs} ms</span>
												{/if}
											</span>
										{:else}
											<span class="inline-flex items-center gap-1 text-error">
												<XCircle class="h-3.5 w-3.5" />
												<span class="max-w-md truncate" title={delivery.error ?? ''}>
													{delivery.error ?? m.notifications_deliveryFailed()}
												</span>
												<button
													class="btn gap-1 btn-ghost btn-xs"
													disabled={retryingId === delivery.id}
													onclick={() => retryDelivery(delivery)}
												>
													{#if retryingId === delivery.id}
														<Loader2 class="h-3 w-3 animate-spin" />
													{/if}
													{m.notifications_actionRetry()}
												</button>
											</span>
										{/if}
									</td>
								</tr>
							{/each}
						</tbody>
					</table>
				</div>
			{/if}
		</div>
	</div>
</SettingsPage>

<NotificationConnectionModal
	open={modalOpen}
	connection={editing}
	providers={data.providers}
	events={data.events}
	api={instanceNotifications}
	eventsHelp={m.notifications_helpEvents()}
	onClose={() => (modalOpen = false)}
	onSaved={refreshAll}
/>

<ConfirmationModal
	open={deleteTarget !== null}
	title={m.notifications_deleteTitle()}
	message={m.notifications_deleteMessage({ name: deleteTarget?.name ?? '' })}
	confirmLabel={m.action_delete()}
	confirmVariant="error"
	loading={deleting}
	onConfirm={confirmDelete}
	onCancel={() => (deleteTarget = null)}
/>
