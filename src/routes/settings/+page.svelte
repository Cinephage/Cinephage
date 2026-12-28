<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import { SettingsPage } from '#lib/components/ui/settings/index.js';
	import { SettingsHub, settingsGroups } from '#lib/components/settings/index.js';
</script>

<svelte:head>
	<title>{m.nav_settings()} - Cinephage</title>
</svelte:head>

<SettingsPage title={m.nav_settings()} subtitle={m.settings_ia_hubSubtitle()}>
	<SettingsHub groups={settingsGroups} />
</SettingsPage>
