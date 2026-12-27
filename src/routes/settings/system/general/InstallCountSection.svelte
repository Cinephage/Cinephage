<script lang="ts">
	import { untrack } from 'svelte';
	import { updateInstallCount, updateInstallCountId } from '#lib/api/settings.js';
	import { InstallCountPayloadView } from '#lib/components/install-count/index.js';
	import { SettingsSection } from '#lib/components/ui/settings/index.js';
	import * as m from '#lib/paraglide/messages.js';
	import type { InstallCountStatus } from '#lib/shared/install-count.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import { formatDisplayDate } from '#lib/utils/format.js';

	let { status }: { status: InstallCountStatus } = $props();

	let enabled = $state(untrack(() => status.enabled === true));
	let payload = $state(untrack(() => status.payload));
	let idEnabled = $state(untrack(() => status.idEnabled));
	let saving = $state(false);
	let savingId = $state(false);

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

	async function toggleId() {
		const next = !idEnabled;
		idEnabled = next;
		savingId = true;
		try {
			const updated = await updateInstallCountId(next);
			idEnabled = updated.idEnabled;
			payload = updated.payload;
			toasts.success(updated.idEnabled ? m.installCount_idEnabled() : m.installCount_idDisabled());
		} catch (cause) {
			idEnabled = !next;
			toasts.error(m.installCount_saveFailed(), {
				description: cause instanceof Error ? cause.message : undefined
			});
		} finally {
			savingId = false;
		}
	}
</script>

<SettingsSection title={m.installCount_title()} description={m.installCount_description()}>
	{#snippet actions()}
		<input
			type="checkbox"
			class="toggle toggle-primary"
			bind:checked={() => enabled, toggle}
			disabled={saving || savingId}
			aria-label={m.installCount_title()}
		/>
	{/snippet}

	<div class="space-y-4 rounded-lg bg-base-100 p-4">
		<InstallCountPayloadView {payload} />
		<p class="text-sm text-base-content/70">
			{status.lastSentAt
				? m.installCount_lastSent({ date: formatDisplayDate(status.lastSentAt) })
				: m.installCount_neverSent()}
		</p>

		<div class="border-t border-base-content/10 pt-4">
			<div class="flex items-start justify-between gap-4">
				<div class="space-y-1">
					<p class="text-sm font-medium">{m.installCount_idTitle()}</p>
					<p class="text-sm text-base-content/70">{m.installCount_idDescription()}</p>
				</div>
				<input
					type="checkbox"
					class="toggle shrink-0 toggle-primary"
					bind:checked={() => idEnabled, toggleId}
					disabled={saving || savingId || (!enabled && !idEnabled)}
					aria-label={m.installCount_idTitle()}
				/>
			</div>
		</div>
	</div>
</SettingsSection>
