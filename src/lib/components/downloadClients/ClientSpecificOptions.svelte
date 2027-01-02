<script lang="ts">
	import type { DownloadClientDefinition } from '#lib/types/downloadClient.js';
	import NntpServerSettings from './forms/NntpServerSettings.svelte';
	import DownloadClientSettings from './forms/DownloadClientSettings.svelte';

	interface Props {
		maxConnections: number;
		priority: number;
		movieCategory: string;
		tvCategory: string;
		musicCategory: string;
		recentPriority: 'normal' | 'high' | 'force';
		olderPriority: 'normal' | 'high' | 'force';
		initialState: 'start' | 'pause' | 'force';
		sequentialDownload: boolean;
		removeAfterImport: boolean;
		seedRatioLimit: string;
		seedTimeLimit: number | null;
		downloadPathLocal: string;
		downloadPathRemote: string;
		tempPathLocal: string;
		tempPathRemote: string;
		isNntpServer: boolean;
		selectedDefinition: DownloadClientDefinition | null;
		usesApiKey: boolean;
		isMountModeClient: boolean;
		onBrowse: (field: 'downloadPathLocal' | 'tempPathLocal') => void;
	}

	let {
		maxConnections = $bindable(),
		priority = $bindable(),
		movieCategory = $bindable(),
		tvCategory = $bindable(),
		musicCategory = $bindable(),
		recentPriority = $bindable(),
		olderPriority = $bindable(),
		initialState = $bindable(),
		sequentialDownload = $bindable(),
		removeAfterImport = $bindable(),
		seedRatioLimit = $bindable(),
		seedTimeLimit = $bindable(),
		downloadPathLocal = $bindable(),
		downloadPathRemote = $bindable(),
		tempPathLocal = $bindable(),
		tempPathRemote = $bindable(),
		isNntpServer,
		selectedDefinition = null,
		usesApiKey,
		isMountModeClient,
		onBrowse
	}: Props = $props();
</script>

{#if isNntpServer}
	<NntpServerSettings bind:maxConnections bind:priority />
{:else}
	<DownloadClientSettings
		section="categories"
		definition={selectedDefinition}
		bind:movieCategory
		bind:tvCategory
		bind:musicCategory
		bind:recentPriority
		bind:olderPriority
		bind:initialState
		bind:sequentialDownload
		bind:removeAfterImport
		bind:seedRatioLimit
		bind:seedTimeLimit
		bind:downloadPathLocal
		bind:downloadPathRemote
		bind:tempPathLocal
		bind:tempPathRemote
		isSabnzbd={usesApiKey}
		isMountMode={isMountModeClient}
		{onBrowse}
	/>
{/if}
