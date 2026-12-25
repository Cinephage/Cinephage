<script lang="ts">
	import { Check, Copy, Loader2, ShieldCheck } from '@lucide/svelte';
	import * as m from '#lib/paraglide/messages.js';
	import { authClient } from '#lib/auth/client.js';
	import { describeTotp, qrPath } from '#lib/auth/totp.js';
	import { FormInput } from '#lib/components/ui/form/index.js';
	import { ModalHeader, ModalWrapper } from '#lib/components/ui/modal/index.js';
	import { SettingsSection } from '#lib/components/ui/settings/index.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import { copyToClipboard } from '#lib/utils/clipboard.js';
	import { twoFactorError } from './two-factor-error.js';

	interface Props {
		enabled: boolean;
		/** Without a password there is no sign-in that would ask for a code. */
		hasPassword: boolean;
		username: string;
		onChange: () => Promise<void>;
	}

	let { enabled, hasPassword, username, onChange }: Props = $props();

	type Task = 'enable' | 'codes' | 'disable';
	const TITLES: Record<Task, () => string> = {
		enable: m.twoFactor_enable,
		codes: m.twoFactor_newCodes,
		disable: m.twoFactor_disable
	};

	let task = $state<Task | null>(null);
	let password = $state('');
	let code = $state('');
	/** Given once the password was right: what the app scans. */
	let setup = $state.raw<{ uri: string; key: string } | null>(null);
	let codes = $state.raw<string[]>([]);
	/** The codes are shown once two-factor is on, or right after new ones were made. */
	let showCodes = $state(false);
	let working = $state(false);
	let failure = $state('');

	const qr = $derived(setup && qrPath(setup.uri));

	function open(next: Task) {
		task = next;
		password = '';
		code = '';
		setup = null;
		codes = [];
		showCodes = false;
		failure = '';
	}

	async function run(
		action: () => Promise<{ error: Parameters<typeof twoFactorError>[0] | null }>
	) {
		working = true;
		failure = '';
		try {
			const { error } = await action();
			if (error) failure = twoFactorError(error);
			return !error;
		} catch (error) {
			failure = error instanceof Error ? error.message : m.login_unexpectedError();
			return false;
		} finally {
			working = false;
		}
	}

	async function submit(event: SubmitEvent) {
		event.preventDefault();
		if (task === 'enable' && setup) {
			const accepted = await run(() =>
				authClient.twoFactor.verifyTotp({ code: code.replace(/\s/g, '') })
			);
			if (accepted) {
				showCodes = true;
				await onChange();
			} else {
				code = '';
			}
		} else if (task === 'enable') {
			await run(async () => {
				const result = await authClient.twoFactor.enable({ password });
				if (result.data && 'totpURI' in result.data) {
					setup = describeTotp(result.data.totpURI, username);
					codes = result.data.backupCodes;
				}
				return result;
			});
		} else if (task === 'codes') {
			await run(async () => {
				const result = await authClient.twoFactor.generateBackupCodes({ password });
				if (result.data) {
					codes = result.data.backupCodes;
					showCodes = true;
				}
				return result;
			});
		} else if (await run(() => authClient.twoFactor.disable({ password }))) {
			task = null;
			toasts.success(m.twoFactor_disabled());
			await onChange();
		}
	}

	async function copyCodes() {
		if (await copyToClipboard(codes.join('\n'))) toasts.success(m.common_copiedToClipboard());
		else toasts.error(m.common_failedToCopy());
	}
</script>

<SettingsSection title={m.twoFactor_title()} description={m.twoFactor_description()}>
	{#if enabled}
		<div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
			<p class="flex items-center gap-2 text-sm">
				<Check class="h-4 w-4 text-success" />
				{m.twoFactor_on()}
			</p>
			<div class="flex flex-wrap gap-2">
				<button class="btn btn-outline btn-sm" onclick={() => open('codes')}>
					{m.twoFactor_newCodes()}
				</button>
				<button class="btn btn-ghost text-error btn-sm" onclick={() => open('disable')}>
					{m.twoFactor_disable()}
				</button>
			</div>
		</div>
	{:else if hasPassword}
		<div>
			<button class="btn btn-outline btn-sm" onclick={() => open('enable')}>
				<ShieldCheck class="h-4 w-4" />
				{m.twoFactor_enable()}
			</button>
		</div>
	{:else}
		<p class="text-sm text-base-content/60">{m.twoFactor_noPassword()}</p>
	{/if}
</SettingsSection>

{#if task}
	<ModalWrapper open onClose={() => (task = null)} maxWidth="md" labelledBy="two-factor-title">
		<ModalHeader id="two-factor-title" title={TITLES[task]()} onClose={() => (task = null)} />
		{#if showCodes}
			<div class="space-y-4">
				<p class="text-sm">{m.twoFactor_codesHelp()}</p>
				<ul
					class="grid grid-cols-2 gap-2 rounded-box bg-base-200 p-4 text-center font-mono text-sm"
				>
					{#each codes as recoveryCode (recoveryCode)}
						<li>{recoveryCode}</li>
					{/each}
				</ul>
			</div>
			<div class="modal-action">
				<button class="btn btn-ghost" onclick={copyCodes}>
					<Copy class="h-4 w-4" />
					{m.action_copy()}
				</button>
				<button class="btn btn-primary" onclick={() => (task = null)}>
					{m.twoFactor_codesSaved()}
				</button>
			</div>
		{:else}
			<form class="space-y-4" onsubmit={submit}>
				{#if setup && qr}
					<p class="text-sm">{m.twoFactor_scan()}</p>
					<svg
						viewBox="0 0 {qr.size} {qr.size}"
						class="mx-auto w-52 rounded-lg bg-white"
						role="img"
						aria-label={m.twoFactor_qrCode()}
						shape-rendering="crispEdges"
					>
						<path d={qr.path} fill="black" />
					</svg>
					<p class="text-center text-xs text-base-content/70">
						{m.twoFactor_typeKey()}
						<span class="mt-1 block font-mono text-sm break-all select-all">{setup.key}</span>
					</p>
					<FormInput id="two-factor-code" label={m.twoFactor_code()} required bind:value={code} />
				{:else}
					<p class="text-sm text-base-content/70">
						{task === 'disable'
							? m.twoFactor_disableHelp()
							: task === 'codes'
								? m.twoFactor_newCodesHelp()
								: m.twoFactor_enableHelp()}
					</p>
					<FormInput
						id="two-factor-password"
						type="password"
						label={m.profile_currentPassword()}
						required
						bind:value={password}
					/>
				{/if}
				{#if failure}
					<p class="text-sm text-error" role="alert">{failure}</p>
				{/if}
				<div class="modal-action">
					<button type="button" class="btn btn-ghost" onclick={() => (task = null)}>
						{m.action_cancel()}
					</button>
					<button
						class="btn {task === 'disable' ? 'btn-error' : 'btn-primary'}"
						disabled={working || !(setup ? code.trim() : password)}
					>
						{#if working}<Loader2 class="h-4 w-4 animate-spin" />{/if}
						{task === 'disable' ? m.twoFactor_disable() : m.action_next()}
					</button>
				</div>
			</form>
		{/if}
	</ModalWrapper>
{/if}
