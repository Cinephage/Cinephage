<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import SettingsTabs from './SettingsTabs.svelte';

	let { active }: { active: 'overview' | 'media' | 'insights' } = $props();

	const tabs = $derived([
		{
			id: 'overview',
			label: m.common_overview(),
			href: '/settings/monitoring/status'
		},
		{
			id: 'media',
			label: m.settings_ia_statusTabMedia(),
			href: '/settings/monitoring/status/media'
		},
		{
			id: 'insights',
			label: m.settings_ia_statusTabInsights(),
			href: '/settings/monitoring/status/insights'
		}
	]);
</script>

<SettingsTabs {tabs} {active} />
