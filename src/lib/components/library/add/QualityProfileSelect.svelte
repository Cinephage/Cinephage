<script lang="ts">
	import { BarChart3 } from '@lucide/svelte';
	import * as m from '#lib/paraglide/messages.js';

	interface Profile {
		id: string;
		name: string;
		description?: string;
	}

	interface Props {
		profiles: Profile[];
		selected: string;
		disabled?: boolean;
		/** Shows a blank "follow the default" option ahead of the concrete profiles. */
		inheritLabel?: string;
		/** Static footer hint, shown regardless of selection (used when `inheritLabel` is set). */
		hint?: string;
	}

	let { profiles, selected = $bindable(), disabled = false, inheritLabel, hint }: Props = $props();

	const selectedProfile = $derived(profiles.find((profile) => profile.id === selected));
</script>

<label class="form-control min-w-0" for="quality-profile">
	<span class="label-text mb-1 flex items-center gap-2 font-medium">
		<BarChart3 class="h-4 w-4 shrink-0" />
		{m.common_qualityProfile()}
	</span>
	<select
		id="quality-profile"
		class="select-bordered select w-full max-w-full"
		bind:value={selected}
		{disabled}
	>
		{#if inheritLabel !== undefined}
			<option value="">{inheritLabel}</option>
		{/if}
		{#each profiles as profile (profile.id)}
			<option value={profile.id}>{profile.name}</option>
		{/each}
	</select>
	{#if hint}
		<span class="mt-1 text-xs text-base-content/60">{hint}</span>
	{:else if selectedProfile?.description}
		<p class="mt-1 text-xs text-base-content/60">{selectedProfile.description}</p>
	{/if}
</label>
