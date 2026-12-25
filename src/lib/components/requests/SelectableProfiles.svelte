<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import type { ScoringProfileSummary } from '#lib/api/settings.js';

	interface Props {
		profiles: ScoringProfileSummary[];
		selected: string[];
		disabled?: boolean;
		onchange: (selected: string[]) => void;
	}

	let { profiles, selected, disabled = false, onchange }: Props = $props();

	function toggle(id: string) {
		// Drop picks whose profile was deleted since they were saved.
		const known = selected.filter((pick) => profiles.some((profile) => profile.id === pick));
		onchange(known.includes(id) ? known.filter((pick) => pick !== id) : [...known, id]);
	}
</script>

{#if profiles.length === 0}
	<p class="text-sm text-base-content/50">{m.requestsSettings_noProfiles()}</p>
{:else}
	<div class="grid gap-2 sm:grid-cols-2">
		{#each profiles as profile (profile.id)}
			<label
				class="flex cursor-pointer items-start gap-2.5 rounded-lg border border-base-content/10 px-3 py-2.5 hover:border-base-content/20"
			>
				<input
					type="checkbox"
					class="checkbox mt-0.5 checkbox-sm checkbox-primary"
					{disabled}
					checked={selected.includes(profile.id)}
					onchange={() => toggle(profile.id)}
				/>
				<span class="min-w-0">
					<span class="flex items-center gap-1.5 text-sm font-medium">
						{profile.name}
						{#if profile.isDefault}
							<span class="badge badge-ghost badge-xs">{m.requests_profileDefault()}</span>
						{/if}
					</span>
					{#if profile.description}
						<span class="mt-0.5 block text-xs text-base-content/50">
							{profile.description}
						</span>
					{/if}
				</span>
			</label>
		{/each}
	</div>
{/if}
