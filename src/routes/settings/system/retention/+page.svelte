<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import { SettingsPage } from '#lib/components/ui/settings/index.js';
	import HistoryRetentionSettings from '#lib/components/settings/HistoryRetentionSettings.svelte';
	import LogRetentionSettings from '#lib/components/settings/LogRetentionSettings.svelte';
	import ActivityRetentionSettings from '#lib/components/settings/ActivityRetentionSettings.svelte';
</script>

<svelte:head>
	<title>{m.settings_ia_dataRetention()} - Cinephage</title>
</svelte:head>

<SettingsPage title={m.settings_ia_dataRetention()} subtitle={m.settings_ia_dataRetentionDesc()}>
	<HistoryRetentionSettings />
	<div class="grid items-start gap-6 lg:grid-cols-2">
		<LogRetentionSettings />
		<ActivityRetentionSettings />
	</div>
</SettingsPage>
