<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import {
		Download,
		Activity,
		DatabaseSearch,
		ListTodo,
		AlertTriangle,
		HardDrive,
		Plus,
		Settings
	} from '@lucide/svelte';
	import { resolve } from '$app/paths';
	import type { DashboardConfig } from '#lib/types/dashboard.js';
	import { needsSetup } from './quick-actions.js';

	interface Props {
		config: DashboardConfig;
		hasLibraryContent: boolean;
	}

	let { config, hasLibraryContent }: Props = $props();
</script>

{#if needsSetup(config, hasLibraryContent)}
	<section class="rounded-box bg-base-200 p-5">
		<h2 class="font-semibold">{m.dashboard_quickActions_setupTitle()}</h2>
		<div class="mt-3 flex flex-wrap gap-2">
			<a href={resolve('settings/integrations/indexers')} class="btn btn-sm">
				<DatabaseSearch class="h-4 w-4" />
				{m.dashboard_quickActions_addIndexer()}
			</a>
			<a href={resolve('settings/integrations/download-clients')} class="btn btn-sm">
				<Download class="h-4 w-4" />
				{m.dashboard_quickActions_addDownloadClient()}
			</a>
			<a href={`${resolve('settings/library/libraries')}?tab=folders`} class="btn btn-sm">
				<HardDrive class="h-4 w-4" />
				{m.dashboard_quickActions_addRootFolder()}
			</a>
			{#if !config.tmdbConfigured}
				<a href={resolve('settings/system/metadata-providers')} class="btn btn-sm">
					<Settings class="h-4 w-4" />
					{m.dashboard_quickActions_configureTmdb()}
				</a>
			{/if}
		</div>
	</section>
{:else}
	<nav
		class="grid w-full grid-cols-2 gap-2 sm:flex sm:w-auto sm:flex-wrap"
		aria-label={m.dashboard_quickActions_title()}
	>
		<a href={resolve('library/import')} class="btn btn-sm">
			<Download class="h-4 w-4" />
			{m.dashboard_quickActions_import()}
		</a>
		<a href={resolve('activity')} class="btn btn-sm">
			<Activity class="h-4 w-4" />
			{m.dashboard_quickActions_viewActivity()}
		</a>
		<a href={resolve('settings/integrations/indexers')} class="btn btn-sm">
			{#if config.indexerCount === 0}
				<AlertTriangle class="h-4 w-4 text-warning" />
				{m.dashboard_quickActions_addIndexer()}
			{:else}
				<DatabaseSearch class="h-4 w-4" />
				{m.dashboard_quickActions_indexers()}
			{/if}
		</a>
		<a href={resolve('settings/monitoring/tasks')} class="btn btn-sm">
			<ListTodo class="h-4 w-4" />
			{m.dashboard_quickActions_tasks()}
		</a>
		<a href={resolve('discover')} class="btn col-span-2 btn-primary btn-sm">
			<Plus class="h-4 w-4" />
			{m.dashboard_addContent()}
		</a>
	</nav>
{/if}
