<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import { untrack } from 'svelte';
	import { AlertCircle, Check, Mail, RefreshCw, Send, Trash2 } from '@lucide/svelte';
	import { SettingsSection } from '#lib/components/ui/settings/index.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import {
		removeMailServer,
		saveMailServer,
		testMailServer,
		type MailServerForm,
		type MailServerView
	} from '#lib/api/settings.js';

	let {
		mailServer,
		resetLinkReady,
		adminEmail
	}: { mailServer: MailServerView | null; resetLinkReady: boolean; adminEmail: string } = $props();

	// One-time seed from `data`, like the External URL field: this is
	// editable draft state, not a mirror of the server value.
	const initial = untrack(() => mailServer);
	let view = $state<MailServerView | null>(initial);
	let form = $state<MailServerForm>({
		host: initial?.host ?? '',
		port: initial?.port ?? 587,
		security: initial?.security ?? 'starttls',
		username: initial?.username ?? '',
		password: '',
		from: initial?.from ?? '',
		allowInvalidCerts: initial?.allowInvalidCerts ?? false
	});
	// Accounts from external sign-ins carry a placeholder address no one reads.
	let testTo = $state(untrack(() => (/\.users\.local$/i.test(adminEmail) ? '' : adminEmail)));

	let saving = $state(false);
	let testing = $state(false);
	let removing = $state(false);
	let error = $state('');

	const configured = $derived(view?.configured === true);

	function onSecurityChange() {
		// Follow the conventional port unless the user typed their own.
		const port = String(form.port);
		if (form.security === 'tls' && (port === '587' || port === '25')) form.port = 465;
		else if (form.security === 'starttls' && port === '465') form.port = 587;
	}

	async function save() {
		saving = true;
		error = '';
		try {
			const result = await saveMailServer(form);
			view = result.mailServer;
			form.password = '';
			toasts.success(m.settings_system_mailServerSaved());
		} catch (err) {
			error = err instanceof Error ? err.message : String(err);
		} finally {
			saving = false;
		}
	}

	async function sendTest() {
		testing = true;
		error = '';
		try {
			await testMailServer(form, testTo.trim());
			toasts.success(m.settings_system_mailServerTestSent());
		} catch (err) {
			error = err instanceof Error ? err.message : String(err);
		} finally {
			testing = false;
		}
	}

	async function remove() {
		removing = true;
		error = '';
		try {
			const result = await removeMailServer();
			view = result.mailServer;
			form = { ...form, host: '', username: '', password: '', from: '' };
			toasts.success(m.settings_system_mailServerRemoved());
		} catch (err) {
			error = err instanceof Error ? err.message : String(err);
		} finally {
			removing = false;
		}
	}
</script>

<SettingsSection
	title={m.settings_system_mailServer()}
	description={m.settings_system_mailServerDescription()}
>
	<div class="rounded-lg bg-base-100 p-4">
		<div
			class="flex items-center gap-2 text-sm {!configured
				? 'text-base-content/60'
				: resetLinkReady
					? 'text-success'
					: 'text-warning'}"
		>
			<Mail class="h-4 w-4 shrink-0" />
			<span>
				{!configured
					? m.settings_system_mailServerNotSet()
					: resetLinkReady
						? m.settings_system_mailServerActive()
						: m.settings_system_mailServerNeedsExternalUrl()}
			</span>
		</div>
		<p class="mt-2 text-sm text-base-content/70">{m.settings_system_mailServerHint()}</p>

		<div class="mt-4 grid gap-4 sm:grid-cols-6">
			<div class="sm:col-span-3">
				<label class="label" for="mail-host">
					<span class="label-text">{m.notifications_field_smtpHost()}</span>
				</label>
				<input
					id="mail-host"
					class="input-bordered input w-full"
					placeholder="smtp.example.com"
					autocomplete="off"
					bind:value={form.host}
				/>
			</div>
			<div class="sm:col-span-1">
				<label class="label" for="mail-port">
					<span class="label-text">{m.notifications_field_smtpPort()}</span>
				</label>
				<input
					id="mail-port"
					class="input-bordered input w-full"
					inputmode="numeric"
					bind:value={form.port}
				/>
			</div>
			<div class="sm:col-span-2">
				<label class="label" for="mail-security">
					<span class="label-text">{m.notifications_field_smtpSecurity()}</span>
				</label>
				<select
					id="mail-security"
					class="select-bordered select w-full"
					bind:value={form.security}
					onchange={onSecurityChange}
				>
					<option value="starttls">{m.notifications_option_smtpStarttls()}</option>
					<option value="tls">{m.notifications_option_smtpTls()}</option>
					<option value="none">{m.notifications_option_smtpNone()}</option>
				</select>
			</div>
			<div class="sm:col-span-3">
				<label class="label" for="mail-username">
					<span class="label-text">{m.notifications_field_smtpUsername()}</span>
				</label>
				<input
					id="mail-username"
					class="input-bordered input w-full"
					autocomplete="off"
					bind:value={form.username}
				/>
				<p class="mt-1 text-xs text-base-content/60">{m.notifications_help_smtpUsername()}</p>
				{#if form.security === 'none' && form.username.trim()}
					<p class="mt-1 flex items-start gap-1 text-xs text-warning">
						<AlertCircle class="mt-0.5 h-3 w-3 shrink-0" />
						<span>{m.notifications_help_smtpSecurity()}</span>
					</p>
				{/if}
			</div>
			<div class="sm:col-span-3">
				<label class="label" for="mail-password">
					<span class="label-text">{m.notifications_field_smtpPassword()}</span>
				</label>
				<input
					id="mail-password"
					type="password"
					class="input-bordered input w-full"
					autocomplete="new-password"
					placeholder={view?.passwordSet ? '••••••••' : ''}
					bind:value={form.password}
				/>
				{#if view?.passwordSet}
					<p class="mt-1 text-xs text-base-content/60">
						{m.settings_system_mailServerPasswordKeep()}
					</p>
				{/if}
			</div>
			<div class="sm:col-span-6">
				<label class="label" for="mail-from">
					<span class="label-text">{m.notifications_field_smtpFrom()}</span>
				</label>
				<input
					id="mail-from"
					class="input-bordered input w-full"
					placeholder="Cinephage <cinephage@example.com>"
					bind:value={form.from}
				/>
			</div>
			<label class="flex cursor-pointer items-center gap-3 sm:col-span-6">
				<input
					type="checkbox"
					class="toggle toggle-primary toggle-sm"
					bind:checked={form.allowInvalidCerts}
				/>
				<span class="text-sm">{m.notifications_field_smtpAllowInvalidCerts()}</span>
			</label>
		</div>

		{#if error}
			<div class="mt-3 flex items-center gap-2 text-sm text-error">
				<AlertCircle class="h-4 w-4 shrink-0" />
				<span>{error}</span>
			</div>
		{/if}

		<div class="mt-5 flex flex-col gap-3 border-t border-base-300 pt-4 lg:flex-row lg:items-end">
			<div class="flex-1">
				<label class="label" for="mail-test-to">
					<span class="label-text">{m.settings_system_mailServerTestTo()}</span>
				</label>
				<div class="join w-full">
					<input
						id="mail-test-to"
						type="email"
						class="input-bordered input join-item w-full input-sm"
						placeholder="me@example.com"
						bind:value={testTo}
					/>
					<button
						class="btn join-item gap-2 btn-sm"
						onclick={sendTest}
						disabled={testing || !form.host || !testTo.trim()}
					>
						{#if testing}
							<RefreshCw class="h-4 w-4 animate-spin" />
						{:else}
							<Send class="h-4 w-4" />
						{/if}
						{m.settings_system_mailServerSendTest()}
					</button>
				</div>
			</div>
			<div class="flex gap-2">
				{#if configured}
					<button class="btn gap-2 btn-ghost btn-error btn-sm" onclick={remove} disabled={removing}>
						<Trash2 class="h-4 w-4" />
						{m.settings_system_mailServerRemove()}
					</button>
				{/if}
				<button
					class="btn flex-1 gap-2 btn-primary btn-sm lg:flex-none"
					onclick={save}
					disabled={saving || !form.host || !form.from}
				>
					{#if saving}
						<RefreshCw class="h-4 w-4 animate-spin" />
						{m.common_saving()}
					{:else}
						<Check class="h-4 w-4" />
						{m.settings_system_mailServerSave()}
					{/if}
				</button>
			</div>
		</div>
	</div>
</SettingsSection>
