<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import { AlertCircle, CheckCircle, ChevronRight } from '@lucide/svelte';
	import { refreshAll } from '$app/navigation';
	import { SettingsSection } from '#lib/components/ui/settings/index.js';
	import { ModalFooter, ModalHeader, ModalWrapper } from '#lib/components/ui/modal/index.js';
	import { FormInput } from '#lib/components/ui/form/index.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import { updateTraktSettings } from '#lib/api/settings.js';

	interface Props {
		clientId: string;
		hasClientSecret: boolean;
	}

	let { clientId, hasClientSecret }: Props = $props();

	let open = $state(false);
	let saving = $state(false);
	let error = $state<string | null>(null);
	let newClientId = $state('');
	let newClientSecret = $state('');

	function openModal() {
		newClientId = clientId;
		newClientSecret = '';
		error = null;
		open = true;
	}

	async function save() {
		saving = true;
		error = null;
		try {
			await updateTraktSettings(newClientId.trim(), newClientSecret.trim());
			await refreshAll();
			toasts.success(m.trakt_saved());
			open = false;
		} catch (e) {
			error = e instanceof Error ? e.message : String(e);
		} finally {
			saving = false;
		}
	}
</script>

<SettingsSection title={m.trakt_title()} description={m.trakt_description()}>
	<div class="flex items-center gap-3">
		{#if clientId}
			<div class="badge gap-1 badge-success">
				<CheckCircle class="h-3 w-3" />
				{m.settings_integrations_configured()}
			</div>
		{:else}
			<div class="badge gap-1 badge-ghost">
				<AlertCircle class="h-3 w-3" />
				{m.settings_integrations_notConfigured()}
			</div>
		{/if}
		<button onclick={openModal} class="btn gap-1 btn-primary btn-sm">
			{clientId ? m.action_update() : m.action_configure()}
			<ChevronRight class="h-4 w-4" />
		</button>
	</div>
</SettingsSection>

<ModalWrapper {open} onClose={() => (open = false)} maxWidth="md">
	<ModalHeader title={m.trakt_title()} onClose={() => (open = false)} />
	<form
		onsubmit={async (event) => {
			event.preventDefault();
			await save();
		}}
	>
		<div class="space-y-4 p-4">
			<p class="text-sm text-base-content/70">
				{m.trakt_help({ redirect: 'urn:ietf:wg:oauth:2.0:oob' })}
				<a
					href="https://trakt.tv/oauth/applications"
					target="_blank"
					rel="noopener noreferrer"
					class="link link-primary"
				>
					trakt.tv/oauth/applications
				</a>
			</p>
			<FormInput id="trakt-client-id" label={m.trakt_clientId()} bind:value={newClientId} />
			<FormInput
				id="trakt-client-secret"
				type="password"
				label={m.trakt_clientSecret()}
				bind:value={newClientSecret}
				placeholder={hasClientSecret ? m.trakt_secretKept() : ''}
				helpText={m.trakt_secretHelp()}
			/>
			{#if error}
				<div class="alert alert-error"><span>{error}</span></div>
			{/if}
		</div>
		<ModalFooter onCancel={() => (open = false)} onSave={save} {saving} />
	</form>
</ModalWrapper>
