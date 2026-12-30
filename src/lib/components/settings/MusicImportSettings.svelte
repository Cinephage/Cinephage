<script lang="ts">
	import { untrack } from 'svelte';
	import { SettingsSection } from '#lib/components/ui/settings/index.js';
	import { updateMusicSettings } from '#lib/api/music.js';
	import * as m from '#lib/paraglide/messages.js';
	import { toasts } from '#lib/stores/toast.svelte.js';

	let { initialSkipSongs }: { initialSkipSongs: boolean } = $props();

	let skipSongs = $state(untrack(() => initialSkipSongs));
	let saving = $state(false);

	/** Saved at once, like the sidecar switches of the same page. */
	async function save(next: boolean) {
		skipSongs = next;
		saving = true;
		try {
			await updateMusicSettings({ skipSongsAlreadyInLibrary: next });
			toasts.success(m.settings_fileManagement_saved());
		} catch (err) {
			skipSongs = !next;
			toasts.error(err instanceof Error ? err.message : m.common_failedToSave());
		} finally {
			saving = false;
		}
	}
</script>

<SettingsSection
	title={m.nav_music()}
	description={m.settings_fileManagement_musicSectionDescription()}
>
	<label
		class={[
			'flex cursor-pointer items-start gap-4 rounded-lg border p-4 transition-colors',
			skipSongs ? 'border-primary bg-primary/5' : 'border-base-300 hover:border-base-content/30'
		]}
	>
		<input
			type="checkbox"
			class="checkbox mt-0.5 shrink-0 checkbox-primary"
			checked={skipSongs}
			disabled={saving}
			onchange={(e) => save(e.currentTarget.checked)}
		/>
		<div class="min-w-0 flex-1">
			<span class="font-medium">{m.settings_fileManagement_skipSongsLabel()}</span>
			<p class="mt-1 text-sm text-base-content/60">
				{m.settings_fileManagement_skipSongsDesc()}
			</p>
		</div>
	</label>
</SettingsSection>
