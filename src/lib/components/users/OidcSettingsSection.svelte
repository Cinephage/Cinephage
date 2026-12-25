<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import { untrack } from 'svelte';
	import { Copy, Plus, Trash2 } from '@lucide/svelte';
	import { ApiError, apiPost, apiPut } from '#lib/api/client.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import { SettingsSection } from '#lib/components/ui/settings/index.js';
	import type { getOidcSettingsView } from '#lib/server/auth/oidc-config.js';

	type OidcView = Awaited<ReturnType<typeof getOidcSettingsView>>;
	type EnvField = OidcView['settings']['envLocked'][number];
	type RoleRow = { group: string; role: 'admin' | 'user' };

	let { initial }: { initial: OidcView } = $props();

	const ENV_NAMES: Record<EnvField, string> = {
		issuerUrl: 'OIDC_ISSUER_URL',
		clientId: 'OIDC_CLIENT_ID',
		clientSecret: 'OIDC_CLIENT_SECRET',
		buttonLabel: 'OIDC_BUTTON_LABEL'
	};

	let view = $state(untrack(() => initial));
	let enabled = $state(false);
	let issuerUrl = $state('');
	let clientId = $state('');
	let clientSecret = $state('');
	let buttonLabel = $state('');
	let newUserSignIn = $state(false);
	let linkByVerifiedEmail = $state(false);
	let groupsClaim = $state('groups');
	let roleMappings = $state<RoleRow[]>([]);
	let syncRole = $state(true);
	let hidePasswordForm = $state(false);
	let saving = $state(false);
	let testing = $state(false);

	function reset(next: OidcView) {
		view = next;
		const s = next.settings;
		enabled = s.enabled;
		issuerUrl = s.issuerUrl;
		clientId = s.clientId;
		clientSecret = '';
		buttonLabel = s.buttonLabel;
		newUserSignIn = s.newUserSignIn;
		linkByVerifiedEmail = s.linkByVerifiedEmail;
		groupsClaim = s.groupsClaim;
		roleMappings = s.roleMappings.map((row) => ({ ...row }));
		syncRole = s.syncRole;
		hidePasswordForm = s.hidePasswordForm;
	}

	$effect(() => reset(initial));

	const locked = (field: EnvField) => view.settings.envLocked.includes(field);

	async function save() {
		saving = true;
		try {
			const body: Record<string, unknown> = {
				enabled,
				newUserSignIn,
				linkByVerifiedEmail,
				groupsClaim: groupsClaim.trim() || 'groups',
				roleMappings: roleMappings
					.map((row) => ({ group: row.group.trim(), role: row.role }))
					.filter((row) => row.group !== ''),
				syncRole,
				hidePasswordForm
			};
			if (!locked('issuerUrl')) body.issuerUrl = issuerUrl;
			if (!locked('clientId')) body.clientId = clientId;
			if (!locked('buttonLabel')) body.buttonLabel = buttonLabel;
			if (!locked('clientSecret') && clientSecret !== '') body.clientSecret = clientSecret;

			const response = await apiPut<OidcView & { strandedUsers?: number }>(
				'/api/settings/users/oidc',
				body
			);
			if ((response.strandedUsers ?? 0) > 0) {
				// Allowed, but not silently: those accounts now have no way in
				// until an admin gives them a password.
				toasts.warning(m.users_ssoStranded({ count: response.strandedUsers ?? 0 }));
			}
			reset({ settings: response.settings, callbackUrl: response.callbackUrl });
			toasts.success(m.users_ssoSaved());
		} catch (error) {
			// The server refuses two saves with a code: those say what to fix.
			const code =
				error instanceof ApiError ? (error.response as { code?: string }).code : undefined;
			toasts.error(
				code === 'no-admin-password'
					? m.users_ssoNoAdminPassword()
					: code === 'incomplete'
						? m.users_ssoIncomplete()
						: m.users_ssoSaveFailed()
			);
		} finally {
			saving = false;
		}
	}

	async function testConnection() {
		testing = true;
		try {
			const result = await apiPost<{ issuer: string }>('/api/settings/users/oidc/test');
			toasts.success(m.users_ssoTestOk({ issuer: result.issuer }));
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			toasts.error(m.users_ssoTestFailed({ error: reason }));
		} finally {
			testing = false;
		}
	}

	async function copyCallback() {
		try {
			await navigator.clipboard.writeText(view.callbackUrl);
			toasts.success(m.users_ssoCallbackCopied());
		} catch {
			// Clipboard can be unavailable on plain-http origins; the field stays selectable.
		}
	}
</script>

{#snippet envHint(field: EnvField)}
	{#if locked(field)}
		<p class="mt-1 text-xs text-base-content/60">
			{m.users_ssoSetByEnv({ name: ENV_NAMES[field] })}
		</p>
	{/if}
{/snippet}

<SettingsSection title={m.users_ssoTitle()} description={m.users_ssoDescription()}>
	<div class="space-y-5">
		<label class="flex cursor-pointer items-start justify-between gap-4">
			<span class="block text-sm font-medium">{m.users_ssoEnabledLabel()}</span>
			<input type="checkbox" class="toggle shrink-0 toggle-primary" bind:checked={enabled} />
		</label>

		<div class="grid gap-4 sm:grid-cols-2">
			<div class="sm:col-span-2">
				<label class="label" for="oidc-issuer">
					<span class="label-text">{m.users_ssoIssuerLabel()}</span>
				</label>
				<input
					id="oidc-issuer"
					type="url"
					class="input-bordered input w-full"
					placeholder="https://auth.example.com/application/o/cinephage/"
					bind:value={issuerUrl}
					disabled={locked('issuerUrl')}
				/>
				{#if issuerUrl.trim().toLowerCase().startsWith('http://')}
					<p class="mt-1 text-xs text-warning">{m.users_ssoIssuerInsecure()}</p>
				{/if}
				{@render envHint('issuerUrl')}
			</div>
			<div>
				<label class="label" for="oidc-client-id">
					<span class="label-text">{m.users_ssoClientIdLabel()}</span>
				</label>
				<input
					id="oidc-client-id"
					type="text"
					class="input-bordered input w-full"
					bind:value={clientId}
					disabled={locked('clientId')}
					autocomplete="off"
				/>
				{@render envHint('clientId')}
			</div>
			<div>
				<label class="label" for="oidc-client-secret">
					<span class="label-text">{m.users_ssoClientSecretLabel()}</span>
				</label>
				<input
					id="oidc-client-secret"
					type="password"
					class="input-bordered input w-full"
					placeholder={view.settings.hasClientSecret ? m.users_ssoClientSecretSaved() : ''}
					bind:value={clientSecret}
					disabled={locked('clientSecret')}
					autocomplete="new-password"
				/>
				{@render envHint('clientSecret')}
			</div>
			<div>
				<label class="label" for="oidc-label">
					<span class="label-text">{m.users_ssoButtonLabel()}</span>
				</label>
				<input
					id="oidc-label"
					type="text"
					class="input-bordered input w-full"
					placeholder="Authentik"
					maxlength={64}
					bind:value={buttonLabel}
					disabled={locked('buttonLabel')}
				/>
				{@render envHint('buttonLabel')}
			</div>
			<div>
				<label class="label" for="oidc-callback">
					<span class="label-text">{m.users_ssoCallbackLabel()}</span>
				</label>
				<div class="join w-full">
					<input
						id="oidc-callback"
						type="text"
						class="input-bordered input join-item w-full font-mono text-xs"
						value={view.callbackUrl}
						readonly
					/>
					<button
						type="button"
						class="btn join-item"
						aria-label={m.users_ssoCopyCallback()}
						onclick={copyCallback}
					>
						<Copy class="h-4 w-4" />
					</button>
				</div>
				<p class="mt-1 text-xs text-base-content/60">{m.users_ssoCallbackHint()}</p>
			</div>
		</div>

		<label class="flex cursor-pointer items-start justify-between gap-4">
			<span>
				<span class="block text-sm font-medium">{m.users_ssoNewUsersLabel()}</span>
				<span class="mt-0.5 block text-xs text-base-content/60">{m.users_ssoNewUsersHint()}</span>
			</span>
			<input type="checkbox" class="toggle shrink-0 toggle-primary" bind:checked={newUserSignIn} />
		</label>

		<label class="flex cursor-pointer items-start justify-between gap-4">
			<span>
				<span class="block text-sm font-medium">{m.users_ssoLinkByEmailLabel()}</span>
				<span class="mt-0.5 block text-xs text-base-content/60">
					{m.users_ssoLinkByEmailHint()}
				</span>
			</span>
			<input
				type="checkbox"
				class="toggle shrink-0 toggle-warning"
				bind:checked={linkByVerifiedEmail}
			/>
		</label>

		<div class="space-y-3">
			<div>
				<span class="block text-sm font-medium">{m.users_ssoRolesTitle()}</span>
				<span class="mt-0.5 block text-xs text-base-content/60">{m.users_ssoRolesHint()}</span>
			</div>
			<div class="max-w-xs">
				<label class="label" for="oidc-groups-claim">
					<span class="label-text">{m.users_ssoGroupsClaimLabel()}</span>
				</label>
				<input
					id="oidc-groups-claim"
					type="text"
					class="input-bordered input w-full font-mono input-sm"
					bind:value={groupsClaim}
				/>
			</div>
			{#each roleMappings as row, index (index)}
				<div class="flex items-center gap-2">
					<input
						type="text"
						class="input-bordered input w-full input-sm"
						placeholder={m.users_ssoGroupPlaceholder()}
						aria-label={m.users_ssoGroupPlaceholder()}
						bind:value={row.group}
					/>
					<select
						class="select-bordered select select-sm"
						aria-label={m.users_ssoRoleLabel()}
						bind:value={row.role}
					>
						<option value="admin">{m.users_roleAdmin()}</option>
						<option value="user">{m.users_roleUser()}</option>
					</select>
					<button
						type="button"
						class="btn btn-ghost text-error btn-sm"
						aria-label={m.action_delete()}
						onclick={() => roleMappings.splice(index, 1)}
					>
						<Trash2 class="h-4 w-4" />
					</button>
				</div>
			{/each}
			<button
				type="button"
				class="btn gap-1.5 btn-ghost btn-sm"
				onclick={() => roleMappings.push({ group: '', role: 'user' })}
			>
				<Plus class="h-4 w-4" />
				{m.users_ssoAddMapping()}
			</button>
		</div>

		<label class="flex cursor-pointer items-start justify-between gap-4">
			<span>
				<span class="block text-sm font-medium">{m.users_ssoSyncRoleLabel()}</span>
				<span class="mt-0.5 block text-xs text-base-content/60">{m.users_ssoSyncRoleHint()}</span>
			</span>
			<input type="checkbox" class="toggle shrink-0 toggle-primary" bind:checked={syncRole} />
		</label>

		<label class="flex cursor-pointer items-start justify-between gap-4">
			<span>
				<span class="block text-sm font-medium">{m.users_ssoHidePasswordLabel()}</span>
				<span class="mt-0.5 block text-xs text-base-content/60">
					{m.users_ssoHidePasswordHint()}
				</span>
			</span>
			<input
				type="checkbox"
				class="toggle shrink-0 toggle-primary"
				bind:checked={hidePasswordForm}
			/>
		</label>

		<div class="flex justify-end gap-2">
			<button
				type="button"
				class="btn btn-ghost btn-sm"
				disabled={saving || testing}
				onclick={testConnection}
			>
				{#if testing}
					<span class="loading loading-xs loading-spinner">&#8203;</span>
				{/if}
				{m.users_ssoTestConnection()}
			</button>
			<button type="button" class="btn btn-primary btn-sm" disabled={saving} onclick={save}>
				{#if saving}
					<span class="loading loading-xs loading-spinner">&#8203;</span>
				{/if}
				{m.action_save()}
			</button>
		</div>
	</div>
</SettingsSection>
