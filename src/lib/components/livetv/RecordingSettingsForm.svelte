<script lang="ts">
	import { untrack } from 'svelte';
	import * as m from '#lib/paraglide/messages.js';
	import { saveRecordingSettings } from '#lib/api/recordings.js';
	import FolderBrowser from '#lib/components/library/FolderBrowser.svelte';
	import { FormInput } from '#lib/components/ui/form/index.js';
	import { SettingsSection } from '#lib/components/ui/settings/index.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import type { RecordingSettings } from '#lib/shared/recordings.js';

	interface Props {
		settings: RecordingSettings;
		onSaved: () => Promise<void> | void;
	}

	let { settings, onSaved }: Props = $props();

	const form = $state(untrack(() => ({ ...settings })));
	let browsing = $state(false);
	let saving = $state(false);

	async function save(event: SubmitEvent) {
		event.preventDefault();
		saving = true;
		try {
			await saveRecordingSettings(form);
			toasts.success(m.recordings_saved());
			await onSaved();
		} catch (error) {
			toasts.error(error instanceof Error ? error.message : String(error));
		} finally {
			saving = false;
		}
	}
</script>

<SettingsSection title={m.recordings_settings()} description={m.recordings_settingsDescription()}>
	<form class="space-y-3" onsubmit={save}>
		<div class="flex items-end gap-2">
			<div class="min-w-0 flex-1">
				<FormInput id="recordings-folder" label={m.recordings_folder()} bind:value={form.folder} />
			</div>
			<button type="button" class="btn btn-outline btn-sm" onclick={() => (browsing = !browsing)}>
				{m.action_browse()}
			</button>
		</div>
		{#if browsing}
			<FolderBrowser
				value={form.folder || '/'}
				onSelect={(path) => {
					form.folder = path;
					browsing = false;
				}}
				onCancel={() => (browsing = false)}
			/>
		{/if}
		<div class="grid gap-3 sm:grid-cols-2">
			<FormInput
				id="recordings-start-early"
				type="number"
				min={0}
				max={60}
				label={m.recordings_startEarly()}
				bind:value={form.startEarly}
			/>
			<FormInput
				id="recordings-end-late"
				type="number"
				min={0}
				max={180}
				label={m.recordings_endLate()}
				bind:value={form.endLate}
			/>
		</div>
		<div class="flex justify-end">
			<button class="btn btn-primary btn-sm" disabled={saving}>{m.action_save()}</button>
		</div>
	</form>
</SettingsSection>
