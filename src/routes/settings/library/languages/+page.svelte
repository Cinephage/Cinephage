<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import { SettingsPage } from '#lib/components/ui/settings/index.js';
	import { Info, RefreshCw, Save, CheckCircle } from '@lucide/svelte';
	import { page } from '$app/state';
	import { SettingsTabs } from '#lib/components/settings/index.js';
	import SubtitleProvidersSettings from '#lib/components/settings/SubtitleProvidersSettings.svelte';
	import LanguageSettingsForm from '#lib/components/settings/languages/LanguageSettingsForm.svelte';
	import LanguageProfilesManager from '#lib/components/settings/languages/LanguageProfilesManager.svelte';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();

	let settingsForm = $state<LanguageSettingsForm | undefined>();
	let dirty = $state(false);
	let busy = $state(false);
	let saved = $state(false);
	type LanguageTab = 'languages' | 'providers';
	let activeTab = $state<LanguageTab>(
		page.url.searchParams.get('tab') === 'providers' ? 'providers' : 'languages'
	);
	const tabs = $derived([
		{ id: 'languages', label: m.nav_languages() },
		{ id: 'providers', label: m.nav_subtitleProviders() }
	]);
	function selectTab(id: string) {
		activeTab = id === 'providers' ? 'providers' : 'languages';
	}
</script>

<svelte:head>
	<title>{m.settings_ia_languagesSubtitles()} - Cinephage</title>
</svelte:head>

<SettingsPage title={m.settings_ia_languagesSubtitles()} subtitle={m.settings_languages_subtitle()}>
	{#snippet actions()}
		{#if activeTab === 'languages'}
			<button
				class="btn gap-2 btn-primary btn-sm"
				onclick={() => settingsForm?.save()}
				disabled={!dirty || busy}
			>
				{#if busy}
					<RefreshCw class="h-4 w-4 animate-spin" />
					{m.common_saving()}
				{:else if saved}
					<CheckCircle class="h-4 w-4" />
					{m.settings_languages_savedShort()}
				{:else}
					<Save class="h-4 w-4" />
					{m.settings_languages_saveButton()}
				{/if}
			</button>
		{/if}
	{/snippet}

	<SettingsTabs {tabs} active={activeTab} onSelect={selectTab} />

	{#if activeTab === 'languages'}
		{#if dirty}
			<div class="alert alert-warning">
				<div class="flex items-start gap-3">
					<Info class="mt-0.5 h-5 w-5 shrink-0" />
					<div>
						<p class="font-medium">{m.settings_languages_unsavedChanges()}</p>
						<p class="text-sm opacity-90">{m.settings_languages_unsavedChangesDesc()}</p>
					</div>
				</div>
			</div>
		{/if}

		<LanguageProfilesManager
			profiles={data.profiles}
			defaultProfileId={data.settings.defaultProfileId}
		/>

		<LanguageSettingsForm
			bind:this={settingsForm}
			bind:dirty
			bind:busy
			bind:saved
			settings={data.settings}
			countries={data.countries}
		/>
	{:else}
		<SubtitleProvidersSettings {data} />
	{/if}
</SettingsPage>
