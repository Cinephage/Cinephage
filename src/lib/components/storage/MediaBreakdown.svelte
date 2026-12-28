<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import { resolvePath } from '#lib/utils/routing.js';
	import { goto } from '$app/navigation';
	import { BreakdownBar } from '#lib/components/ui/index.js';
	import { SettingsSection } from '#lib/components/ui/settings/index.js';

	type BreakdownItem = { label: string; count: number };

	interface Props {
		resolutionBreakdown: BreakdownItem[];
		codecBreakdown: BreakdownItem[];
		hdrBreakdown: BreakdownItem[];
		audioCodecBreakdown: BreakdownItem[];
		containerBreakdown: BreakdownItem[];
	}

	let {
		resolutionBreakdown,
		codecBreakdown,
		hdrBreakdown,
		audioCodecBreakdown,
		containerBreakdown
	}: Props = $props();

	function totalLabel(items: BreakdownItem[]): string {
		const total = items.reduce((sum, i) => sum + i.count, 0);
		return `${total} item${total === 1 ? '' : 's'}`;
	}

	function makeSegmentClicker(param: string): (s: { label: string; value: number }) => void {
		return (s) =>
			goto(
				resolvePath(`/settings/monitoring/status/media?${param}=${encodeURIComponent(s.label)}`)
			);
	}
</script>

{#if resolutionBreakdown.length > 0 || codecBreakdown.length > 0}
	<div class="mt-6 grid gap-4 md:grid-cols-2 lg:grid-cols-3">
		<SettingsSection title={m.activity_filters_resolution()} variant="card">
			<BreakdownBar
				segments={resolutionBreakdown.map((i) => ({ label: i.label, value: i.count }))}
				totalLabel={totalLabel(resolutionBreakdown)}
				onSegmentClick={makeSegmentClicker('resolution')}
			/>
		</SettingsSection>
		<SettingsSection title={m.library_movies_filterVideoCodec()} variant="card">
			<BreakdownBar
				segments={codecBreakdown.map((i) => ({ label: i.label, value: i.count }))}
				totalLabel={totalLabel(codecBreakdown)}
				onSegmentClick={makeSegmentClicker('videoCodec')}
			/>
		</SettingsSection>
		<SettingsSection title="HDR / SDR" variant="card">
			<BreakdownBar
				segments={hdrBreakdown.map((i) => ({ label: i.label, value: i.count }))}
				totalLabel={totalLabel(hdrBreakdown)}
				onSegmentClick={makeSegmentClicker('hdrFormat')}
			/>
		</SettingsSection>
		<SettingsSection title={m.search_labelAudioCodec()} variant="card">
			<BreakdownBar
				segments={audioCodecBreakdown.map((i) => ({ label: i.label, value: i.count }))}
				totalLabel={totalLabel(audioCodecBreakdown)}
				onSegmentClick={makeSegmentClicker('audioCodec')}
			/>
		</SettingsSection>
		<SettingsSection title={m.library_mediaInfo_container()} variant="card">
			<BreakdownBar
				segments={containerBreakdown.map((i) => ({ label: i.label, value: i.count }))}
				totalLabel={totalLabel(containerBreakdown)}
				onSegmentClick={makeSegmentClicker('container')}
			/>
		</SettingsSection>
	</div>
{/if}
