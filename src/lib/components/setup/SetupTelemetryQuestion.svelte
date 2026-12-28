<script lang="ts">
	import { Loader2 } from '@lucide/svelte';
	import { getInstallCountStatus, updateInstallCount } from '#lib/api/settings.js';
	import { adminCrumbs } from '#lib/components/settings/admin-ia.js';
	import * as m from '#lib/paraglide/messages.js';
	import type { InstallCountPayload } from '#lib/shared/install-count.js';
	import { toasts } from '#lib/stores/toast.svelte.js';

	let { onAnswered }: { onAnswered: () => Promise<void> } = $props();

	let saving = $state(false);
	let payload = $state<InstallCountPayload | null>(null);
	let payloadError = $state('');

	const settingsPath = $derived(
		adminCrumbs('/settings/system/general')
			.map((crumb) => crumb.label)
			.join(' → ')
	);

	/** Building the report tests the graphics cards, so only when someone asks to see it. */
	async function showPayload() {
		if (payload) return;
		payloadError = '';
		try {
			payload = (await getInstallCountStatus()).payload;
		} catch (cause) {
			payloadError = cause instanceof Error ? cause.message : String(cause);
		}
	}

	async function answer(enabled: boolean) {
		saving = true;
		try {
			await updateInstallCount(enabled);
			toasts.success(enabled ? m.installCount_enabled() : m.installCount_disabled());
			await onAnswered();
		} catch (cause) {
			toasts.error(m.installCount_saveFailed(), {
				description: cause instanceof Error ? cause.message : undefined
			});
		} finally {
			saving = false;
		}
	}
</script>

<section
	class="space-y-3 rounded-lg border border-base-300 p-4"
	aria-labelledby="setup-telemetry-question"
>
	<h3 id="setup-telemetry-question" class="font-semibold">{m.installCount_question()}</h3>
	<p class="text-sm text-base-content/70">{m.installCount_description()}</p>
	<details
		class="text-sm"
		ontoggle={(event) => {
			if (event.currentTarget.open) void showPayload();
		}}
	>
		<summary class="cursor-pointer text-base-content/70">{m.installCount_payloadLabel()}</summary>
		{#if payload}
			<pre
				class="mt-2 max-h-72 overflow-auto rounded-lg bg-base-300 p-3 text-xs break-words whitespace-pre-wrap">{JSON.stringify(
					payload,
					null,
					2
				)}</pre>
		{:else if payloadError}
			<p class="mt-2 text-error" role="alert">{payloadError}</p>
		{:else}
			<Loader2 class="mt-2 h-4 w-4 animate-spin" />
		{/if}
	</details>
	<!-- Both answers look the same: neither is the expected one. -->
	<div class="flex flex-wrap items-center gap-2">
		<button type="button" class="btn btn-sm" disabled={saving} onclick={() => answer(true)}>
			{m.installCount_yes()}
		</button>
		<button type="button" class="btn btn-sm" disabled={saving} onclick={() => answer(false)}>
			{m.installCount_no()}
		</button>
	</div>
	<p class="text-xs text-base-content/60">{m.installCount_changeLater({ path: settingsPath })}</p>
</section>
