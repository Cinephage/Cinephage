<script lang="ts">
	import { untrack } from 'svelte';
	import {
		updateInstallCount,
		updateInstallCountId,
		updateInstallCountSections
	} from '#lib/api/settings.js';
	import { InstallCountPayloadView } from '#lib/components/install-count/index.js';
	import { SettingsSection } from '#lib/components/ui/settings/index.js';
	import * as m from '#lib/paraglide/messages.js';
	import type {
		InstallCountStatus,
		TelemetrySection,
		TelemetrySections
	} from '#lib/shared/install-count.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import { formatDisplayDate } from '#lib/utils/format.js';

	let { status }: { status: InstallCountStatus } = $props();

	let enabled = $state(untrack(() => status.enabled === true));
	let payload = $state(untrack(() => status.payload));
	let idEnabled = $state(untrack(() => status.idEnabled));
	let sections = $state<TelemetrySections>(untrack(() => ({ ...status.sections })));
	let saving = $state(false);
	let savingId = $state(false);
	let savingSection = $state<TelemetrySection | null>(null);

	const sectionDefs: {
		key: TelemetrySection;
		title: () => string;
		description: () => string;
	}[] = [
		{
			key: 'users',
			title: m.installCount_sectionUsersTitle,
			description: m.installCount_sectionUsersDescription
		},
		{
			key: 'libraries',
			title: m.installCount_sectionLibrariesTitle,
			description: m.installCount_sectionLibrariesDescription
		},
		{
			key: 'catalog',
			title: m.installCount_sectionCatalogTitle,
			description: m.installCount_sectionCatalogDescription
		},
		{
			key: 'features',
			title: m.installCount_sectionFeaturesTitle,
			description: m.installCount_sectionFeaturesDescription
		},
		{
			key: 'activity',
			title: m.installCount_sectionActivityTitle,
			description: m.installCount_sectionActivityDescription
		}
	];

	function busy(): boolean {
		return saving || savingId || savingSection !== null;
	}

	async function toggle() {
		const next = !enabled;
		enabled = next;
		saving = true;
		try {
			const updated = await updateInstallCount(next);
			enabled = updated.enabled === true;
			idEnabled = updated.idEnabled;
			sections = { ...updated.sections };
			payload = updated.payload;
			toasts.success(updated.enabled ? m.installCount_enabled() : m.installCount_disabled());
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

	async function toggleSection(section: TelemetrySection) {
		const next = !sections[section];
		sections = { ...sections, [section]: next };
		savingSection = section;
		try {
			const updated = await updateInstallCountSections({
				[section]: next
			} as Partial<TelemetrySections>);
			idEnabled = updated.idEnabled;
			sections = { ...updated.sections };
			payload = updated.payload;
			toasts.success(m.installCount_saved());
		} catch (cause) {
			sections = { ...sections, [section]: !next };
			toasts.error(m.installCount_saveFailed(), {
				description: cause instanceof Error ? cause.message : undefined
			});
		} finally {
			savingSection = null;
		}
	}
</script>

<SettingsSection title={m.installCount_title()} description={m.installCount_description()}>
	{#snippet actions()}
		<input
			type="checkbox"
			class="toggle toggle-primary"
			bind:checked={() => enabled, toggle}
			disabled={busy()}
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

		<div class="space-y-4 border-t border-base-content/10 pt-4">
			<div class="space-y-1">
				<p class="text-sm font-medium">{m.installCount_sectionsTitle()}</p>
				<p class="text-sm text-base-content/70">{m.installCount_sectionsDescription()}</p>
			</div>

			{#each sectionDefs as section (section.key)}
				<div class="flex items-start justify-between gap-4">
					<div class="space-y-1">
						<p class="text-sm font-medium">{section.title()}</p>
						<p class="text-sm text-base-content/70">{section.description()}</p>
					</div>
					<input
						type="checkbox"
						class="toggle shrink-0 toggle-primary"
						checked={sections[section.key]}
						onchange={() => toggleSection(section.key)}
						disabled={busy()}
						aria-label={section.title()}
					/>
				</div>
			{/each}

			<div class="flex items-start justify-between gap-4 border-t border-base-content/10 pt-4">
				<div class="space-y-1">
					<p class="text-sm font-medium">{m.installCount_idTitle()}</p>
					<p class="text-sm text-base-content/70">{m.installCount_idDescription()}</p>
				</div>
				<input
					type="checkbox"
					class="toggle shrink-0 toggle-primary"
					bind:checked={() => idEnabled, toggleId}
					disabled={busy() || (!enabled && !idEnabled)}
					aria-label={m.installCount_idTitle()}
				/>
			</div>
		</div>
	</div>
</SettingsSection>
