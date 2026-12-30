<script lang="ts">
	import { onMount } from 'svelte';
	import { Loader2, Pencil, Plus, Send, Trash2 } from '@lucide/svelte';
	import { SettingsSection } from '#lib/components/ui/settings/index.js';
	import { ConfirmationModal } from '#lib/components/ui/modal/index.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import * as m from '#lib/paraglide/messages.js';
	import {
		listPersonalNotifications,
		personalNotifications,
		type NotificationConnection,
		type NotificationProvider
	} from '#lib/api/notifications.js';
	import NotificationConnectionModal from './NotificationConnectionModal.svelte';
	import { eventLabel, statusOf } from './labels.js';

	let connections = $state<NotificationConnection[]>([]);
	let providers = $state<NotificationProvider[]>([]);
	let events = $state<string[]>([]);
	let loading = $state(true);
	let modalOpen = $state(false);
	let editing = $state<NotificationConnection | null>(null);
	let deleteTarget = $state<NotificationConnection | null>(null);
	/** Id of the row a request is running for. */
	let busyId = $state<string | null>(null);

	onMount(() => void load().finally(() => (loading = false)));

	async function load() {
		try {
			({ connections, providers, events } = await listPersonalNotifications());
		} catch (error) {
			showError(error);
		}
	}

	function showError(error: unknown) {
		toasts.error(error instanceof Error ? error.message : String(error));
	}

	function openModal(connection: NotificationConnection | null) {
		editing = connection;
		modalOpen = true;
	}

	/** Runs one row action, then reloads: a test changes the row's status too. */
	async function run(connection: NotificationConnection, action: () => Promise<void>) {
		busyId = connection.id;
		try {
			await action();
			await load();
		} catch (error) {
			showError(error);
		} finally {
			busyId = null;
		}
	}

	const toggle = (connection: NotificationConnection) =>
		run(connection, async () => {
			await personalNotifications.update(connection.id, { enabled: !connection.enabled });
		});

	const test = (connection: NotificationConnection) =>
		run(connection, async () => {
			const result = await personalNotifications.test(connection.id);
			if (result.ok) toasts.success(m.notifications_testSuccess({ name: connection.name }));
			else toasts.error(result.error ?? m.notifications_testFailed({ name: connection.name }));
		});

	const remove = (connection: NotificationConnection) =>
		run(connection, async () => {
			await personalNotifications.remove(connection.id);
			deleteTarget = null;
			toasts.success(m.notifications_deleted());
		});
</script>

<SettingsSection
	startsSecondColumn
	title={m.profile_notificationsTitle()}
	description={m.profile_notificationsIntro()}
>
	{#snippet actions()}
		<button
			class="btn gap-1.5 btn-ghost btn-sm"
			disabled={providers.length === 0}
			onclick={() => openModal(null)}
		>
			<Plus class="h-4 w-4" />
			{m.notifications_addConnection()}
		</button>
	{/snippet}

	{#if loading}
		<div class="flex items-center gap-2 text-sm text-base-content/60">
			<Loader2 class="h-4 w-4 animate-spin" />
			{m.common_loading()}
		</div>
	{:else if connections.length === 0}
		<p class="text-sm text-base-content/60">{m.profile_notificationsEmpty()}</p>
	{:else}
		<ul class="divide-y divide-base-content/10">
			{#each connections as connection (connection.id)}
				{const status = $derived(statusOf(connection))}
				{const provider = $derived(providers.find(({ id }) => id === connection.provider))}
				<li class="flex flex-wrap items-center gap-3 py-3 first:pt-0 last:pb-0">
					<input
						type="checkbox"
						class="toggle toggle-primary toggle-sm"
						checked={connection.enabled}
						disabled={busyId === connection.id}
						aria-label={`${m.notifications_fieldEnabled()}: ${connection.name}`}
						onchange={() => toggle(connection)}
					/>
					<div class="min-w-0 flex-1">
						<div class="flex flex-wrap items-center gap-2">
							<span class="text-sm font-medium">{connection.name}</span>
							<span class="text-sm text-base-content/60">
								{provider?.label ?? connection.provider}
							</span>
							<span class="badge badge-xs {status.cls}">{status.label}</span>
						</div>
						<div class="mt-0.5 text-xs text-base-content/60">
							{connection.events.includes('*')
								? m.notifications_allEvents()
								: connection.events.map(eventLabel).join(', ')}
						</div>
						{#if status.detail}
							<div class="mt-0.5 truncate text-xs text-base-content/60" title={status.detail}>
								{status.detail}
							</div>
						{/if}
					</div>
					<div class="flex gap-1">
						<button
							class="btn btn-ghost btn-xs"
							disabled={busyId === connection.id}
							aria-label={m.notifications_actionTest()}
							title={m.notifications_actionTest()}
							onclick={() => test(connection)}
						>
							{#if busyId === connection.id}
								<Loader2 class="h-3.5 w-3.5 animate-spin" />
							{:else}
								<Send class="h-3.5 w-3.5" />
							{/if}
						</button>
						<button
							class="btn btn-ghost btn-xs"
							aria-label={m.action_edit()}
							title={m.action_edit()}
							onclick={() => openModal(connection)}
						>
							<Pencil class="h-3.5 w-3.5" />
						</button>
						<button
							class="btn btn-ghost text-error btn-xs"
							aria-label={m.action_delete()}
							title={m.action_delete()}
							onclick={() => (deleteTarget = connection)}
						>
							<Trash2 class="h-3.5 w-3.5" />
						</button>
					</div>
				</li>
			{/each}
		</ul>
	{/if}
</SettingsSection>

<NotificationConnectionModal
	open={modalOpen}
	connection={editing}
	{providers}
	{events}
	api={personalNotifications}
	eventsHelp={m.profile_notificationsEventsHelp()}
	onClose={() => (modalOpen = false)}
	onSaved={load}
/>

<ConfirmationModal
	open={deleteTarget !== null}
	title={m.notifications_deleteTitle()}
	message={m.profile_notificationsDeleteMessage({ name: deleteTarget?.name ?? '' })}
	confirmLabel={m.action_delete()}
	confirmVariant="error"
	loading={busyId !== null && busyId === deleteTarget?.id}
	onConfirm={() => deleteTarget && remove(deleteTarget)}
	onCancel={() => (deleteTarget = null)}
/>
