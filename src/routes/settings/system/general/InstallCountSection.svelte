<script lang="ts">
	import { untrack } from 'svelte';
	import { updateInstallCount } from '#lib/api/settings.js';
	import { InstallCountPayloadView } from '#lib/components/install-count/index.js';
	import { SettingsSection } from '#lib/components/ui/settings/index.js';
	import * as m from '#lib/paraglide/messages.js';
	import type { InstallCountStatus } from '#lib/shared/install-count.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import { formatDisplayDate } from '#lib/utils/format.js';

	let { status }: { status: InstallCountStatus } = $props();

	let enabled = $state(untrack(() => status.enabled === true));
	let saving = $state(false);

	async function toggle() {
		const next = !enabled;
		enabled = next;
		saving = true;
		try {
			await updateInstallCount(next);
			toasts.success(next ? m.installCount_enabled() : m.installCount_disabled());
		} catch (cause) {
			enabled = !next;
			toasts.error(m.installCount_saveFailed(), {
				description: cause instanceof Error ? cause.message : undefined
			});
		} finally {
			saving = false;
		}
	}
</script>

<SettingsSection title={m.installCount_title()} description={m.installCount_description()}>
	{#snippet actions()}
		<input
			type="checkbox"
			class="toggle toggle-primary"
			bind:checked={() => enabled, toggle}
			disabled={saving}
			aria-label={m.installCount_title()}
		/>
	{/snippet}

	<div class="space-y-3 rounded-lg bg-base-100 p-4">
		<InstallCountPayloadView payload={status.payload} />
		<p class="text-sm text-base-content/70">
			{status.lastSentAt
				? m.installCount_lastSent({ date: formatDisplayDate(status.lastSentAt) })
				: m.installCount_neverSent()}
		</p>
	</div>
</SettingsSection>
