<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import { SettingsPage } from '#lib/components/ui/settings/index.js';
	import ArrImportSettings from '#lib/components/arr-import/ArrImportSettings.svelte';
	import SeerrImportSettings from '#lib/components/seerr-import/SeerrImportSettings.svelte';
</script>

<svelte:head>
	<title>{m.settings_ia_imports()} - Cinephage</title>
</svelte:head>

<SettingsPage title={m.settings_ia_imports()} subtitle={m.settings_ia_importsDescription()}>
	<ArrImportSettings />
	<SeerrImportSettings />
</SettingsPage>
