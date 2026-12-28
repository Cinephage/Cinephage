<script lang="ts">
	import { EighthNotes, User } from '@lucide/svelte';
	import * as m from '#lib/paraglide/messages.js';
	import CommonOptions from './add/CommonOptions.svelte';
	import MonitoredToggle from './add/MonitoredToggle.svelte';
	import type { RootFolderWithSpaceAndDefault as RootFolder } from '#lib/types/downloadClient.js';

	interface ScoringProfile {
		id: string;
		name: string;
		description?: string;
		isBuiltIn: boolean;
		isDefault?: boolean;
		minResolution?: string | null;
		maxResolution?: string | null;
	}

	interface Props {
		kind: 'album' | 'artist';
		title: string;
		subtitle?: string | null;
		coverUrl?: string | null;
		rootFolders: RootFolder[];
		scoringProfiles: ScoringProfile[];
		selectedRootFolder: string;
		selectedScoringProfile: string;
		searchOnAdd: boolean;
		monitored: boolean;
		error: string | null;
		onSearchOnAddInput?: () => void;
		onMonitoredInput?: () => void;
	}

	let {
		kind,
		title,
		subtitle = null,
		coverUrl = null,
		rootFolders,
		scoringProfiles,
		selectedRootFolder = $bindable(),
		selectedScoringProfile = $bindable(),
		searchOnAdd = $bindable(),
		monitored = $bindable(),
		error,
		onSearchOnAddInput,
		onMonitoredInput
	}: Props = $props();
</script>

<div class="space-y-5">
	<div class="flex items-start gap-4">
		{#if coverUrl}
			<img src={coverUrl} alt={title} class="w-16 rounded-md shadow-md" />
		{:else}
			<div class="flex h-16 w-16 items-center justify-center rounded-md bg-base-300">
				{#if kind === 'artist'}
					<User class="h-6 w-6 text-base-content/30" />
				{:else}
					<EighthNotes class="h-6 w-6 text-base-content/30" />
				{/if}
			</div>
		{/if}
		<div class="min-w-0">
			<h3 class="truncate text-lg font-bold">{title}</h3>
			{#if subtitle}
				<p class="truncate text-sm text-base-content/70">{subtitle}</p>
			{/if}
			<span class="mt-1 badge badge-sm badge-accent"> {m.nav_music()} </span>
		</div>
	</div>

	{#if error}
		<div class="alert alert-error">
			<span>{error}</span>
		</div>
	{/if}

	<CommonOptions
		mediaType="music"
		{rootFolders}
		{scoringProfiles}
		{onSearchOnAddInput}
		bind:selectedRootFolder
		bind:selectedScoringProfile
		bind:searchOnAdd
	/>

	<MonitoredToggle
		bind:monitored
		descYes={m.music_add_monitoredDescYes()}
		descNo={m.music_add_monitoredDescNo()}
		onInput={onMonitoredInput}
	/>
</div>
