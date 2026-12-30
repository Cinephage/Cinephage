<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import { page } from '$app/state';
	import { SettingsPage } from '#lib/components/ui/settings/index.js';
	import { SettingsTabs } from '#lib/components/settings/index.js';
	import LiveTvAccountsSettings from '#lib/components/livetv/LiveTvAccountsSettings.svelte';
	import LiveTvGuideSettings from '#lib/components/livetv/LiveTvGuideSettings.svelte';
	import RecordingSettingsForm from '#lib/components/livetv/RecordingSettingsForm.svelte';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();

	type LiveTvTab = 'accounts' | 'guide' | 'recordings';
	function initialTab(): LiveTvTab {
		const tab = page.url.searchParams.get('tab');
		return tab === 'guide' || tab === 'recordings' ? tab : 'accounts';
	}
	let activeTab = $state<LiveTvTab>(initialTab());
	const tabs = $derived([
		{ id: 'accounts', label: m.nav_accounts() },
		{ id: 'guide', label: m.livetv_epgSettings_heading() },
		{ id: 'recordings', label: m.nav_recordings() }
	]);
	function selectTab(id: string) {
		activeTab = id === 'guide' || id === 'recordings' ? id : 'accounts';
	}
</script>

<svelte:head>
	<title>{m.nav_liveTv()} - Cinephage</title>
</svelte:head>

<SettingsPage title={m.nav_liveTv()} subtitle={m.settings_ia_liveTvDesc()}>
	<SettingsTabs {tabs} active={activeTab} onSelect={selectTab} />
	{#if activeTab === 'accounts'}
		<LiveTvAccountsSettings />
	{:else if activeTab === 'guide'}
		<LiveTvGuideSettings
			syncIntervalHours={data.epgSettings.syncIntervalHours}
			retentionHours={data.epgSettings.retentionHours}
		/>
	{:else}
		<RecordingSettingsForm settings={data.recordingSettings} onSaved={() => {}} />
	{/if}
</SettingsPage>
