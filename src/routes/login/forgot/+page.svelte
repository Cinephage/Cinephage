<script lang="ts">
	import { fromAction } from 'svelte/attachments';
	import { enhance } from '$app/forms';
	import { withBase } from '#lib/paths.js';
	import { AlertCircle, ArrowLeft, CheckCircle2, Mail, User } from '@lucide/svelte';
	import * as m from '#lib/paraglide/messages.js';
	import type { ActionData } from './$types';

	let { form }: { form: ActionData } = $props();

	let submitting = $state(false);
	// svelte-ignore state_referenced_locally
	let identifier = $state(form && 'identifier' in form ? String(form.identifier ?? '') : '');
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
				<h1 class="text-3xl font-bold">{m.passwordReset_forgotTitle()}</h1>
				<p class="text-base-content/70">{m.passwordReset_forgotSubtitle()}</p>
			</div>

			{#if form && 'sent' in form && form.sent}
				<div class="mb-4 alert alert-success">
					<CheckCircle2 class="h-5 w-5" />
					<span>{m.passwordReset_sentMessage()}</span>
				</div>
			{:else}
				{#if form && 'rateLimited' in form && form.rateLimited}
					<div class="mb-4 alert alert-error">
						<AlertCircle class="h-5 w-5" />
						<span>{m.passwordReset_rateLimited()}</span>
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
					<div class="form-control">
						<label class="label" for="identifier">
							<span class="label-text flex items-center gap-2">
								<User class="h-4 w-4" />
								{m.passwordReset_identifierLabel()}
							</span>
						</label>
						<input
							id="identifier"
							name="identifier"
							type="text"
							class="input-bordered input w-full"
							placeholder={m.passwordReset_identifierPlaceholder()}
							bind:value={identifier}
							required
							autocomplete="username"
						/>
					</div>

					<button type="submit" class="btn w-full btn-primary" disabled={submitting || !identifier}>
						{#if submitting}
							<span class="loading loading-sm loading-spinner"></span>
						{:else}
							<Mail class="h-4 w-4" />
						{/if}
						{m.passwordReset_sendButton()}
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
