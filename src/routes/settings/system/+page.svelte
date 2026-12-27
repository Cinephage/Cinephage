<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import { SettingsPage } from '#lib/components/ui/settings/index.js';
	import { SettingsHub, systemGroups } from '#lib/components/settings/index.js';
</script>

<svelte:head>
	<title>{m.nav_system()} - Cinephage</title>
</svelte:head>

<SettingsPage title={m.nav_system()} subtitle={m.settings_ia_systemSubtitle()}>
	<SettingsHub groups={systemGroups} />
</SettingsPage>
