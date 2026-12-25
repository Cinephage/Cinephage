<script lang="ts">
	import { AlertCircle, ShieldCheck } from '@lucide/svelte';
	import * as m from '#lib/paraglide/messages.js';
	import { authClient } from '#lib/auth/client.js';
	import { twoFactorError } from './two-factor-error.js';

	interface Props {
		onVerified: () => Promise<void> | void;
		/** Back to the password: the user gave up, or `message` says why it has to be typed again. */
		onRestart: (message?: string) => void;
	}

	let { onVerified, onRestart }: Props = $props();

	let code = $state('');
	let useRecoveryCode = $state(false);
	let trustDevice = $state(false);
	let checking = $state(false);
	let failure = $state('');

	const label = $derived(useRecoveryCode ? m.twoFactor_recoveryCode() : m.twoFactor_code());

	async function verify(event: SubmitEvent) {
		event.preventDefault();
		checking = true;
		failure = '';
		try {
			const { error } = useRecoveryCode
				? await authClient.twoFactor.verifyBackupCode({ code: code.trim(), trustDevice })
				: await authClient.twoFactor.verifyTotp({ code: code.replace(/\s/g, ''), trustDevice });
			if (!error) return await onVerified();
			if (
				error.code === 'INVALID_TWO_FACTOR_COOKIE' ||
				error.code === 'TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE'
			) {
				return onRestart(m.twoFactor_expired());
			}
			failure = twoFactorError(error);
			code = '';
		} catch (error) {
			failure = error instanceof Error ? error.message : m.login_unexpectedError();
		} finally {
			checking = false;
		}
	}
</script>

<form class="space-y-4" onsubmit={verify}>
	<p class="flex items-start gap-2 text-sm text-base-content/70">
		<ShieldCheck class="mt-0.5 h-4 w-4 shrink-0" />
		{useRecoveryCode ? m.twoFactor_recoveryPrompt() : m.twoFactor_prompt()}
	</p>
	{#if failure}
		<div class="alert alert-error" role="alert">
			<AlertCircle class="h-5 w-5" />
			<span>{failure}</span>
		</div>
	{/if}
	{#key useRecoveryCode}
		<!-- svelte-ignore a11y_autofocus -->
		<input
			type="text"
			class="input-bordered input w-full text-center font-mono text-lg tracking-widest"
			aria-label={label}
			placeholder={label}
			inputmode={useRecoveryCode ? 'text' : 'numeric'}
			autocomplete={useRecoveryCode ? 'off' : 'one-time-code'}
			autocapitalize="off"
			spellcheck="false"
			autofocus
			required
			bind:value={code}
		/>
	{/key}
	<label class="label cursor-pointer justify-start gap-2">
		<input type="checkbox" class="checkbox checkbox-primary" bind:checked={trustDevice} />
		<span class="label-text">{m.twoFactor_trustDevice()}</span>
	</label>
	<button type="submit" class="btn w-full btn-primary" disabled={checking || !code.trim()}>
		{#if checking}
			<span class="loading loading-spinner">&#8203;</span>
		{/if}
		{m.action_signIn()}
	</button>
	<div class="flex justify-between text-sm">
		<button
			type="button"
			class="link link-hover"
			onclick={() => {
				useRecoveryCode = !useRecoveryCode;
				code = '';
				failure = '';
			}}
		>
			{useRecoveryCode ? m.twoFactor_useApp() : m.twoFactor_useRecoveryCode()}
		</button>
		<button type="button" class="link link-hover" onclick={() => onRestart()}>
			{m.action_back()}
		</button>
	</div>
</form>
