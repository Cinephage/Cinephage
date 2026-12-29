<script lang="ts">
	import { invalidate } from '$app/navigation';
	import { withBase } from '#lib/paths.js';
	import * as m from '#lib/paraglide/messages.js';
	import { getLocale } from '#lib/paraglide/runtime.js';
	import { SettingsPage } from '#lib/components/ui/settings/index.js';
	import { testIntegrationHealth } from '#lib/api/diagnostics.js';
	import type {
		IntegrationHealth,
		IntegrationKind,
		IntegrationStatus
	} from '#lib/server/diagnostics/integration-health.js';
	import {
		CircleCheck,
		CircleDashed,
		CirclePause,
		CircleX,
		LoaderCircle,
		Plug,
		RefreshCw,
		TriangleAlert
	} from '@lucide/svelte';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();

	type TestOutcome = { success: boolean; error?: string; durationMs?: number };

	let problemsOnly = $state(false);
	let refreshing = $state(false);
	let testing = $state<Record<string, boolean>>({});
	let outcomes = $state<Record<string, TestOutcome>>({});

	const KIND_ORDER: IntegrationKind[] = [
		'indexer',
		'download-client',
		'media-server',
		'notification',
		'usenet-server',
		'subtitle-provider',
		'livetv-account'
	];

	const STATUS_ORDER: IntegrationStatus[] = [
		'failing',
		'warning',
		'untested',
		'healthy',
		'disabled'
	];

	function kindLabel(kind: IntegrationKind): string {
		switch (kind) {
			case 'indexer':
				return m.settings_integrationHealth_kindIndexer();
			case 'download-client':
				return m.settings_integrationHealth_kindDownloadClient();
			case 'media-server':
				return m.settings_integrationHealth_kindMediaServer();
			case 'notification':
				return m.settings_integrationHealth_kindNotification();
			case 'usenet-server':
				return m.settings_integrationHealth_kindUsenetServer();
			case 'subtitle-provider':
				return m.settings_integrationHealth_kindSubtitleProvider();
			case 'livetv-account':
				return m.settings_integrationHealth_kindLiveTvAccount();
		}
	}

	function statusLabel(status: IntegrationStatus): string {
		switch (status) {
			case 'healthy':
				return m.settings_integrationHealth_statusHealthy();
			case 'warning':
				return m.settings_integrationHealth_statusWarning();
			case 'failing':
				return m.settings_integrationHealth_statusFailing();
			case 'untested':
				return m.settings_integrationHealth_statusUntested();
			case 'disabled':
				return m.settings_integrationHealth_statusDisabled();
		}
	}

	const STATUS_BADGE: Record<IntegrationStatus, string> = {
		healthy: 'badge-success',
		warning: 'badge-warning',
		failing: 'badge-error',
		untested: 'badge-ghost',
		disabled: 'badge-ghost opacity-70'
	};

	const isProblem = (row: IntegrationHealth) =>
		row.status === 'failing' || row.status === 'warning';

	const counts = $derived(
		STATUS_ORDER.map((status) => ({
			status,
			count: data.integrations.filter((row) => row.status === status).length
		}))
	);

	const groups = $derived(
		KIND_ORDER.map((kind) => ({
			kind,
			rows: data.integrations
				.filter((row) => row.kind === kind && (!problemsOnly || isProblem(row)))
				.sort(
					(a, b) =>
						STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status) ||
						a.name.localeCompare(b.name)
				)
		})).filter((group) => group.rows.length > 0)
	);

	function formatDate(value: string | null): string {
		if (!value) return m.settings_integrationHealth_never();
		const date = new Date(value);
		return Number.isNaN(date.getTime()) ? value : date.toLocaleString(getLocale());
	}

	const rowKey = (row: IntegrationHealth) => `${row.kind}:${row.id}`;

	async function refresh() {
		refreshing = true;
		try {
			await invalidate('app:integration-health');
		} finally {
			refreshing = false;
		}
	}

	async function runTest(row: IntegrationHealth) {
		const key = rowKey(row);
		testing[key] = true;
		delete outcomes[key];
		try {
			const result = await testIntegrationHealth(row.kind, row.id);
			outcomes[key] = {
				success: result.success,
				error: result.error,
				durationMs: result.durationMs
			};
		} catch (error) {
			outcomes[key] = {
				success: false,
				error: error instanceof Error ? error.message : String(error)
			};
		} finally {
			testing[key] = false;
		}
		// The test records its outcome where the integration keeps it; reload to show it.
		await invalidate('app:integration-health');
	}
</script>

<svelte:head>
	<title>{m.settings_integrationHealth_pageTitle()}</title>
</svelte:head>

<SettingsPage
	title={m.settings_integrationHealth_heading()}
	subtitle={m.settings_integrationHealth_subtitle()}
>
	{#snippet actions()}
		<div class="flex w-full flex-wrap items-center gap-3 sm:w-auto">
			<label class="label cursor-pointer gap-2 text-sm">
				<input
					type="checkbox"
					class="toggle toggle-primary toggle-sm"
					bind:checked={problemsOnly}
				/>
				{m.settings_integrationHealth_problemsOnly()}
			</label>
			<button class="btn gap-2 btn-ghost btn-sm" onclick={refresh} disabled={refreshing}>
				<RefreshCw class="h-4 w-4 {refreshing ? 'animate-spin' : ''}" />
				{m.settings_integrationHealth_refresh()}
			</button>
		</div>
	{/snippet}

	<div class="flex flex-wrap gap-2">
		{#each counts as { status, count } (status)}
			<span class="badge gap-1 {STATUS_BADGE[status]}">
				{statusLabel(status)}
				<span class="font-semibold">{count}</span>
			</span>
		{/each}
	</div>

	{#if data.integrations.length === 0}
		<div class="card bg-base-200 p-6 text-center text-base-content/70">
			<Plug class="mx-auto mb-2 h-8 w-8" />
			{m.settings_integrationHealth_empty()}
		</div>
	{:else if groups.length === 0}
		<div class="card bg-base-200 p-6 text-center text-base-content/70">
			<CircleCheck class="mx-auto mb-2 h-8 w-8 text-success" />
			{m.settings_integrationHealth_noProblems()}
		</div>
	{/if}

	{#each groups as group (group.kind)}
		<section class="settings-section">
			<div class="space-y-3">
				<h2 class="flex items-center gap-2 text-lg font-semibold">
					{kindLabel(group.kind)}
					<span class="badge badge-ghost badge-sm">{group.rows.length}</span>
				</h2>
				<div class="overflow-x-auto">
					<table class="table table-sm">
						<thead>
							<tr>
								<th>{m.settings_integrationHealth_colName()}</th>
								<th>{m.settings_integrationHealth_colStatus()}</th>
								<th class="hidden md:table-cell">{m.settings_integrationHealth_colLastCheck()}</th>
								<th class="hidden lg:table-cell">
									{m.settings_integrationHealth_colLastSuccess()}
								</th>
								<th class="hidden sm:table-cell">{m.settings_integrationHealth_colLastError()}</th>
								<th class="text-right">{m.settings_integrationHealth_colActions()}</th>
							</tr>
						</thead>
						<tbody>
							{#each group.rows as row (rowKey(row))}
								{const key = $derived(rowKey(row))}
								{const outcome = $derived(outcomes[key])}
								<tr>
									<td>
										<a class="link font-medium link-hover" href={withBase(row.settingsHref)}>
											{row.name}
										</a>
										{#if row.type}
											<div class="text-xs text-base-content/60">{row.type}</div>
										{/if}
									</td>
									<td>
										<span class="badge gap-1 badge-sm whitespace-nowrap {STATUS_BADGE[row.status]}">
											{#if row.status === 'healthy'}
												<CircleCheck class="h-3 w-3" />
											{:else if row.status === 'warning'}
												<TriangleAlert class="h-3 w-3" />
											{:else if row.status === 'failing'}
												<CircleX class="h-3 w-3" />
											{:else if row.status === 'disabled'}
												<CirclePause class="h-3 w-3" />
											{:else}
												<CircleDashed class="h-3 w-3" />
											{/if}
											{statusLabel(row.status)}
										</span>
										{#if row.status === 'disabled' && row.lastKnownStatus !== 'healthy' && row.lastKnownStatus !== 'untested'}
											<div class="mt-1 text-xs text-base-content/60">
												{m.settings_integrationHealth_lastKnown({
													status: statusLabel(row.lastKnownStatus)
												})}
											</div>
										{/if}
										{#if row.consecutiveFailures}
											<div class="mt-1 text-xs text-base-content/60">
												{m.settings_integrationHealth_failures({ count: row.consecutiveFailures })}
											</div>
										{/if}
										{#if row.lastError}
											<!-- No room for an error column on a phone: show it under the status. -->
											<div
												class="mt-1 line-clamp-3 text-xs text-error sm:hidden"
												title={row.lastError}
											>
												{row.lastError}
											</div>
										{/if}
									</td>
									<td class="hidden text-sm whitespace-nowrap md:table-cell">
										{formatDate(row.lastCheckedAt)}
									</td>
									<td class="hidden text-sm whitespace-nowrap lg:table-cell">
										{formatDate(row.lastSuccessAt)}
									</td>
									<td class="hidden max-w-xs text-sm sm:table-cell">
										{#if row.lastError}
											<span class="line-clamp-2 text-error" title={row.lastError}>
												{row.lastError}
											</span>
										{:else}
											<span class="text-base-content/60">-</span>
										{/if}
									</td>
									<td class="text-right">
										<button
											class="btn btn-outline btn-xs"
											onclick={() => runTest(row)}
											disabled={testing[key]}
										>
											{#if testing[key]}
												<LoaderCircle class="h-3 w-3 animate-spin" />
											{/if}
											{m.settings_integrationHealth_test()}
										</button>
										{#if outcome}
											<div
												class="mt-1 text-xs {outcome.success ? 'text-success' : 'text-error'}"
												title={outcome.error}
											>
												{#if outcome.success}
													{m.settings_integrationHealth_testOk({ ms: outcome.durationMs ?? 0 })}
												{:else}
													{m.settings_integrationHealth_testFailed()}
												{/if}
											</div>
										{/if}
									</td>
								</tr>
							{/each}
						</tbody>
					</table>
				</div>
			</div>
		</section>
	{/each}

	<p class="text-xs text-base-content/60">{m.settings_integrationHealth_footnote()}</p>
</SettingsPage>
