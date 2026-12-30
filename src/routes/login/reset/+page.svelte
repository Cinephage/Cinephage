<script lang="ts">
	import { fromAction } from 'svelte/attachments';
	import { enhance } from '$app/forms';
	import { withBase } from '#lib/paths.js';
	import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from '#lib/auth/password-policy.js';
	import { AlertCircle, ArrowLeft, Eye, EyeOff, KeyRound, Lock } from '@lucide/svelte';
	import * as m from '#lib/paraglide/messages.js';
	import type { ActionData, PageData } from './$types';

	let { data, form }: { data: PageData; form: ActionData } = $props();

	let password = $state('');
	let confirm = $state('');
	let showPassword = $state(false);
	let submitting = $state(false);

	const invalidToken = $derived(!data.token || (form && 'invalidToken' in form));
	const error = $derived.by(() => {
		if (!form) return null;
		if ('tooShort' in form) return m.passwordReset_passwordTooShort();
		if ('tooLong' in form) return m.passwordReset_passwordTooLong();
		if ('mismatch' in form) return m.passwordReset_passwordMismatch();
		if ('failed' in form) return m.passwordReset_resetFailed();
		return null;
	});
	const mismatch = $derived(confirm.length > 0 && password !== confirm);
</script>

<svelte:head>
	<title>{m.passwordReset_pageTitle()}</title>
</svelte:head>

<div class="flex min-h-screen items-center justify-center bg-base-200 p-4">
	<div class="card w-full max-w-md bg-base-100 shadow-xl">
		<div class="card-body">
			<div class="mb-6 space-y-2 text-center">
				<img
					src={withBase('/logo.png')}
					alt="Cinephage"
					class="mx-auto h-20 w-20 rounded-2xl object-contain"
				/>
				<h1 class="text-3xl font-bold">{m.passwordReset_resetTitle()}</h1>
				{#if !invalidToken}
					<p class="text-base-content/70">{m.passwordReset_resetSubtitle()}</p>
				{/if}
			</div>

			{#if invalidToken}
				<div class="mb-4 alert alert-error">
					<AlertCircle class="h-5 w-5" />
					<span>{m.passwordReset_invalidToken()}</span>
				</div>
				<a href={withBase('/login/forgot')} class="btn w-full btn-primary">
					{m.passwordReset_requestNewLink()}
				</a>
			{:else}
				{#if error}
					<div class="mb-4 alert alert-error">
						<AlertCircle class="h-5 w-5" />
						<span>{error}</span>
					</div>
				{/if}

				<form
					method="POST"
					class="space-y-4"
					{@attach fromAction(enhance, () => () => {
						submitting = true;
						return async ({ update }) => {
							await update({ reset: false });
							submitting = false;
						};
					})}
				>
					<input type="hidden" name="token" value={data.token} />
					<input
						type="text"
						name="username"
						autocomplete="username"
						class="hidden"
						tabindex="-1"
						aria-hidden="true"
					/>

					<div class="form-control">
						<label class="label" for="password">
							<span class="label-text flex items-center gap-2">
								<Lock class="h-4 w-4" />
								{m.passwordReset_newPasswordLabel()}
							</span>
						</label>
						<div class="relative">
							<input
								id="password"
								name="password"
								type={showPassword ? 'text' : 'password'}
								class="input-bordered input w-full pr-12"
								placeholder="••••••••"
								bind:value={password}
								minlength={PASSWORD_MIN_LENGTH}
								maxlength={PASSWORD_MAX_LENGTH}
								required
								autocomplete="new-password"
							/>
							<button
								type="button"
								class="btn absolute top-1/2 right-2 z-1 -translate-y-1/2 btn-ghost btn-sm"
								aria-label={showPassword ? m.common_hidePassword() : m.common_showPassword()}
								aria-pressed={showPassword}
								onclick={() => (showPassword = !showPassword)}
							>
								{#if showPassword}
									<EyeOff class="h-4 w-4" />
								{:else}
									<Eye class="h-4 w-4" />
								{/if}
							</button>
						</div>
					</div>

					<div class="form-control">
						<label class="label" for="confirm">
							<span class="label-text flex items-center gap-2">
								<Lock class="h-4 w-4" />
								{m.passwordReset_confirmPasswordLabel()}
							</span>
						</label>
						<input
							id="confirm"
							name="confirm"
							type={showPassword ? 'text' : 'password'}
							class={['input-bordered input w-full', { 'input-error': mismatch }]}
							placeholder="••••••••"
							bind:value={confirm}
							required
							autocomplete="new-password"
						/>
						{#if mismatch}
							<span class="label-text-alt mt-1 text-error">
								{m.passwordReset_passwordMismatch()}
							</span>
						{/if}
					</div>

					<button
						type="submit"
						class="btn w-full btn-primary"
						disabled={submitting || password.length < PASSWORD_MIN_LENGTH || password !== confirm}
					>
						{#if submitting}
							<span class="loading loading-sm loading-spinner"></span>
						{:else}
							<KeyRound class="h-4 w-4" />
						{/if}
						{m.passwordReset_resetButton()}
					</button>
				</form>
			{/if}

			<div class="mt-4 text-center">
				<a href={withBase('/login')} class="inline-flex link items-center gap-1 text-sm link-hover">
					<ArrowLeft class="h-4 w-4" />
					{m.passwordReset_backToLogin()}
				</a>
			</div>
		</div>
	</div>
</div>
