<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import { Check, Copy, Eye, EyeOff, Key, RefreshCw } from '@lucide/svelte';
	import { refreshAll } from '$app/navigation';
	import { createArrApiKey, regenerateApiKey } from '#lib/api/settings.js';
	import { ConfirmationModal } from '#lib/components/ui/modal/index.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import { copyToClipboard } from '#lib/utils/clipboard.js';
	import { formatDisplayDate } from '#lib/utils/format.js';

	let { apiKey }: { apiKey: { id: string; key: string; createdAt?: unknown } | null } = $props();

	let shown = $state(false);
	let copied = $state(false);
	let working = $state(false);
	let confirmOpen = $state(false);

	async function renew() {
		confirmOpen = false;
		working = true;
		const label = m.settings_system_arrKeyLabel();
		const isNew = !apiKey;
		try {
			if (apiKey) await regenerateApiKey(apiKey.id);
			else await createArrApiKey();
			await refreshAll();
			shown = true;
			toasts.success(
				isNew ? m.settings_system_arrKeyCreated() : m.settings_system_keyRegenerated({ label })
			);
		} catch (error) {
			toasts.error(
				error instanceof Error
					? error.message
					: isNew
						? m.settings_system_failedToGenerateApiKeys()
						: m.settings_system_failedToRegenerateKey({ label })
			);
		} finally {
			working = false;
		}
	}

	async function copy() {
		if (!apiKey) return;
		if (!(await copyToClipboard(apiKey.key))) {
			toasts.error(m.settings_system_failedToCopyApiKey());
			return;
		}
		copied = true;
		setTimeout(() => (copied = false), 2000);
	}
</script>

<div class="mt-4">
	{#if apiKey}
		<label class="label" for="arr-api-key">
			<span class="label-text">{m.settings_system_apiKeyLabel()}</span>
		</label>
		<div class="join w-full">
			<input
				id="arr-api-key"
				type="text"
				class="input-bordered input join-item w-full font-mono"
				value={shown ? apiKey.key : `${apiKey.key.split('_')[0]}_${'\u2022'.repeat(32)}`}
				readonly
			/>
			<button
				class="btn join-item btn-ghost"
				onclick={() => (shown = !shown)}
				title={shown ? m.settings_system_hideKey() : m.settings_system_showKey()}
			>
				{#if shown}
					<EyeOff class="h-4 w-4" />
				{:else}
					<Eye class="h-4 w-4" />
				{/if}
			</button>
			<button
				class="btn join-item btn-ghost"
				onclick={copy}
				title={m.settings_system_copyToClipboard()}
			>
				{#if copied}
					<Check class="h-4 w-4 text-success" />
				{:else}
					<Copy class="h-4 w-4" />
				{/if}
			</button>
		</div>
	{/if}

	<p class="mt-2 text-sm text-base-content/70">{m.settings_system_arrKeyDescription()}</p>

	<div
		class="mt-3 flex flex-col gap-3 text-sm text-base-content/70 sm:flex-row sm:items-center sm:justify-between"
	>
		{#if apiKey}
			<span>
				{m.settings_system_created()}: {apiKey.createdAt
					? formatDisplayDate(String(apiKey.createdAt))
					: m.common_na()}
			</span>
			<button class="btn gap-2 btn-sm" onclick={() => (confirmOpen = true)} disabled={working}>
				<RefreshCw class={['h-4 w-4', working && 'animate-spin']} />
				{working ? m.settings_system_regenerating() : m.settings_system_regenerate()}
			</button>
		{:else}
			<button class="btn gap-2 btn-primary btn-sm" onclick={renew} disabled={working}>
				{#if working}
					<RefreshCw class="h-4 w-4 animate-spin" />
				{:else}
					<Key class="h-4 w-4" />
				{/if}
				{m.settings_system_arrKeyCreate()}
			</button>
		{/if}
	</div>
</div>

<ConfirmationModal
	open={confirmOpen}
	title={m.settings_system_regenerateApiKeyTitle()}
	message={m.settings_system_regenerateApiKeyMessage()}
	confirmLabel={m.settings_system_regenerate()}
	confirmVariant="warning"
	loading={working}
	onConfirm={renew}
	onCancel={() => (confirmOpen = false)}
/>
