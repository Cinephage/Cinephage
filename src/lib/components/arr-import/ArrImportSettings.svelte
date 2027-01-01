<script lang="ts">
	import { onMount } from 'svelte';
	import { Loader2 } from '@lucide/svelte';
	import * as m from '#lib/paraglide/messages.js';
	import { FormInput } from '#lib/components/ui/form/index.js';
	import { SettingsSection } from '#lib/components/ui/settings/index.js';
	import ArrImportForm from '#lib/components/arr-import/ArrImportForm.svelte';
	import { getArrImportStatus, previewArrImport, startArrImport } from '#lib/api/arr-import.js';
	import {
		ARR_APP_NAMES,
		type ArrConnection,
		type ArrImportPreview,
		type ArrImportRequest,
		type ArrImportStatus
	} from '#lib/shared/arr-import.js';

	const POLL_MS = 1500;

	let url = $state('');
	let apiKey = $state('');
	let connecting = $state(false);
	let starting = $state(false);
	let failure = $state<string | null>(null);
	let status = $state.raw<ArrImportStatus | null>(null);
	let found = $state.raw<{ connection: ArrConnection; preview: ArrImportPreview } | null>(null);

	const app = $derived(status?.app ? ARR_APP_NAMES[status.app] : '');
	const running = $derived(status?.running ?? false);
	const report = $derived(running ? null : status?.report);

	onMount(async () => {
		try {
			status = await getArrImportStatus();
		} catch (error) {
			failure = messageOf(error);
		}
	});

	// Reads the status again as long as an import runs, whoever started it.
	$effect(() => {
		if (!status?.running) return;
		const timer = setTimeout(async () => {
			try {
				status = await getArrImportStatus();
			} catch {
				// The server may be busy: a new object tries again.
				status = status && { ...status };
			}
		}, POLL_MS);
		return () => clearTimeout(timer);
	});

	const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

	async function connect(event: SubmitEvent) {
		event.preventDefault();
		connecting = true;
		failure = null;
		found = null;
		const connection = { url: url.trim(), apiKey: apiKey.trim() };
		try {
			found = { connection, preview: await previewArrImport(connection) };
		} catch (error) {
			failure = messageOf(error);
		} finally {
			connecting = false;
		}
	}

	async function start(picked: Omit<ArrImportRequest, 'url' | 'apiKey'>) {
		if (!found) return;
		starting = true;
		failure = null;
		try {
			status = await startArrImport({ ...found.connection, ...picked });
			found = null;
			apiKey = '';
		} catch (error) {
			failure = messageOf(error);
		} finally {
			starting = false;
		}
	}
</script>

<div class="space-y-6">
	{#if running}
		<SettingsSection title={m.arrImport_running({ app })} description={m.arrImport_runningHelp()}>
			<progress
				class="progress w-full progress-primary"
				aria-label={m.arrImport_running({ app })}
				value={status?.total ? status.done : undefined}
				max={status?.total || 1}
			></progress>
			{#if status?.total}
				<p class="text-sm text-base-content/60">
					{m.arrImport_progress({ done: status.done, total: status.total })}
				</p>
			{/if}
		</SettingsSection>
	{:else}
		{#if status?.error || report}
			<SettingsSection title={m.arrImport_report({ app })}>
				<div class="space-y-3 text-sm" aria-live="polite">
					{#if status?.error}
						<p class="text-error">{m.arrImport_stopped({ reason: status.error })}</p>
					{/if}
					{#if report}
						<p>
							{m.arrImport_reportCounts({
								titles: report.titles,
								folders: report.folders,
								profiles: report.profiles,
								formats: report.formats,
								clients: report.clients
							})}
							{#if report.naming + report.delays + report.blocked > 0}
								{m.arrImport_reportMore({
									naming: report.naming,
									delays: report.delays,
									blocked: report.blocked
								})}
							{/if}
							{#if report.skippedBlocks > 0}
								{m.arrImport_reportSkippedBlocks({ count: report.skippedBlocks })}
							{/if}
							{#if report.existingTitles > 0}
								{m.arrImport_reportExisting({ count: report.existingTitles })}
							{/if}
							{#if report.unknownEpisodes}
								{m.arrImport_reportUnknownEpisodes({ count: report.unknownEpisodes, app })}
							{/if}
						</p>
						{#if report.problems.length > 0}
							<div>
								<p class="font-medium">
									{m.arrImport_problems({ count: report.problems.length })}
								</p>
								<ul class="mt-1 max-h-64 list-disc overflow-y-auto pl-5 text-base-content/70">
									{#each report.problems as problem, index (index)}
										<li>{problem.name}: {problem.reason}</li>
									{/each}
								</ul>
							</div>
						{/if}
					{/if}
				</div>
			</SettingsSection>
		{/if}

		<SettingsSection title={m.common_connection()} description={m.arrImport_connectionHelp()}>
			<form class="space-y-3" onsubmit={connect}>
				<div class="grid gap-3 sm:grid-cols-2">
					<FormInput
						id="arr-url"
						type="url"
						label={m.arrImport_url()}
						placeholder="http://radarr:7878"
						required
						bind:value={url}
					/>
					<FormInput
						id="arr-key"
						type="password"
						label={m.arrImport_apiKey()}
						helpText={m.arrImport_apiKeyHelp()}
						required
						bind:value={apiKey}
					/>
				</div>
				{#if failure}
					<p class="text-sm text-error" role="alert">{failure}</p>
				{/if}
				<button
					class="btn btn-primary btn-sm"
					disabled={connecting || !url.trim() || !apiKey.trim()}
				>
					{#if connecting}<Loader2 class="h-4 w-4 animate-spin" />{/if}
					{m.arrImport_look()}
				</button>
			</form>
		</SettingsSection>

		{#if found}
			{#key found}
				<ArrImportForm preview={found.preview} {starting} onImport={start} />
			{/key}
		{/if}
	{/if}
</div>
