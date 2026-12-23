<script lang="ts" module>
	import * as m from '#lib/paraglide/messages.js';

	const fallbackMessage = m.error_fallbackMessage();
</script>

<script lang="ts">
	import { resolvePath } from '#lib/utils/routing.js';
	import { page } from '$app/state';
	import { ClipboardCopy } from '@lucide/svelte';
	import { bugReport } from '#lib/stores/bug-report.svelte.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import { copyToClipboard } from '#lib/utils/clipboard.js';

	let { error }: { error: App.Error | undefined } = $props();
	const status = $derived(page.status);
	/** The request cannot be answered; nothing broke, so there is nothing to report. */
	const expected = $derived(status >= 400 && status < 500);
	const message = $derived(
		error?.code === 'NOT_FOUND' ? m.error_pageNotFound() : error?.message || fallbackMessage
	);
	const supportId = $derived(error?.supportId ?? null);
	const errorId = $derived(supportId ?? m.error_supportIdUnavailable());
	const isAdmin = $derived(page.data.user?.role === 'admin');

	async function copyErrorId(): Promise<void> {
		if (!supportId) return;
		const copied = await copyToClipboard(supportId);
		if (copied) {
			toasts.success(m.error_errorIdCopied());
		}
	}
</script>

<svelte:head>
	<title>{m.error_pageTitle({ status: String(status) })}</title>
</svelte:head>

<div class="hero min-h-screen bg-base-200">
	<div class="hero-content w-full max-w-3xl flex-col gap-6 py-16">
		{#if !expected}
			<div class="alert w-fit rounded-full px-4 py-2 alert-error">
				<span class="h-2 w-2 rounded-full bg-error"></span>
				<span class="text-sm font-medium tracking-[0.18em] uppercase">
					{fallbackMessage}
				</span>
			</div>
		{/if}

		<h1 class="w-full max-w-2xl text-4xl font-semibold text-base-content sm:text-5xl">
			{message}
		</h1>

		{#if status === 404 || !expected}
			<p class="w-full max-w-2xl text-base-content/70 sm:text-lg">
				{expected ? m.error_notFoundDescription() : m.error_description()}
			</p>
		{/if}

		<div class="stats w-full stats-vertical shadow-sm sm:stats-horizontal">
			<div class="stat">
				<div class="stat-title text-xs tracking-[0.18em] uppercase">
					{m.error_statusLabel()}
				</div>
				<div class="stat-value text-2xl">{status}</div>
			</div>
			{#if !expected}
				<div class="stat">
					<div class="stat-title text-xs tracking-[0.18em] uppercase">
						{m.error_supportIdLabel()}
					</div>
					<div class="stat-value font-mono text-sm text-error">{errorId}</div>
				</div>
			{/if}
		</div>

		<div class="flex flex-col gap-3 sm:flex-row">
			<a href={resolvePath('/')} class="btn btn-primary">
				{m.error_returnHome()}
			</a>
			<button type="button" class="btn btn-outline" onclick={() => history.back()}>
				{m.error_goBack()}
			</button>
			{#if supportId && !expected}
				<button type="button" class="btn btn-outline" onclick={() => void copyErrorId()}>
					<ClipboardCopy class="h-4 w-4" />
					{m.error_copyId()}
				</button>
			{/if}
			{#if isAdmin && !expected}
				<button
					type="button"
					class="btn btn-outline"
					onclick={() => bugReport.openReport({ supportId })}
				>
					{m.error_reportBug()}
				</button>
			{/if}
		</div>
	</div>
</div>
