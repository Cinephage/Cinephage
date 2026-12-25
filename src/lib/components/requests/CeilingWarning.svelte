<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import type { ScoringProfileSummary } from '#lib/api/settings.js';
	import { isAboveResolution, type DesiredQuality } from '#lib/types/library.js';

	interface Props {
		profiles: ScoringProfileSummary[];
		ceiling: DesiredQuality | null;
	}

	let { profiles, ceiling }: Props = $props();

	// Requests without a picked profile fall back to this one.
	const blocked = $derived(
		profiles.find(
			(profile) => profile.isDefault && isAboveResolution(profile.minResolution, ceiling)
		)
	);
</script>

{#if blocked}
	<p class="mt-2 text-xs text-warning">
		{m.requestsSettings_maxResolutionConflict({
			profile: blocked.name,
			resolution: blocked.minResolution ?? ''
		})}
	</p>
{/if}
