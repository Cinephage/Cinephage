<script lang="ts">
	import { onMount } from 'svelte';
	import { AlertTriangle, CheckCircle2, Loader2, RefreshCw, XCircle } from '@lucide/svelte';
	import { getSetupChecks } from '#lib/api/setup.js';
	import { InstallCountQuestion } from '#lib/components/install-count/index.js';
	import * as m from '#lib/paraglide/messages.js';
	import type { InstallCountPayload } from '#lib/shared/install-count.js';
	import type { SetupCheck, SetupStep } from '#lib/setup/types.js';
	import { resolvePath } from '#lib/utils/routing.js';
	import SetupStepHeader from './SetupStepHeader.svelte';

	interface Props {
		/** Null once the question was answered. */
		installCountQuestion: InstallCountPayload | null;
		onBack: () => void;
		onGoTo: (step: SetupStep) => void;
		onFinish: (path?: string) => void;
	}

	let { installCountQuestion, onBack, onGoTo, onFinish }: Props = $props();

	const INDEXER_SETTINGS = '/settings/integrations/indexers';

	let checks = $state<SetupCheck[]>([]);
	let loading = $state(true);
	let error = $state('');

	const allGood = $derived(checks.length > 0 && checks.every((check) => check.status === 'ok'));

	function describe({ id, status, subject }: SetupCheck): string {
		const inputs = { subject: subject ?? '' };
		switch (id) {
			case 'folders':
				if (status === 'ok') return m.setupAssistant_check_folders_ok();
				return subject
					? m.setupAssistant_check_folders_unusable(inputs)
					: m.setupAssistant_check_folders_none();
			case 'downloads':
				if (status === 'warning') return m.setupAssistant_check_downloads_none();
				return status === 'ok'
					? m.setupAssistant_check_answers(inputs)
					: m.setupAssistant_check_silent(inputs);
			case 'downloads-folder':
				return m.setupAssistant_check_downloadsFolder(inputs);
			case 'media-server':
				if (status === 'warning') return m.setupAssistant_check_media_none();
				return status === 'ok'
					? m.setupAssistant_check_answers(inputs)
					: m.setupAssistant_check_silent(inputs);
			case 'metadata':
				return status === 'ok'
					? m.setupAssistant_check_metadata_ok()
					: m.setupAssistant_check_metadata_none();
			case 'indexers':
				return status === 'ok'
					? m.setupAssistant_check_indexers_ok()
					: m.setupAssistant_check_indexers_none();
		}
	}

	async function check() {
		loading = true;
		error = '';
		try {
			checks = await getSetupChecks();
		} catch (cause) {
			error = cause instanceof Error ? cause.message : m.setupAssistant_connectFailed();
		} finally {
			loading = false;
		}
	}

	onMount(check);
</script>

<SetupStepHeader
	title={m.setupAssistant_finish_title()}
	intro={loading
		? m.setupAssistant_finish_checking()
		: allGood
			? m.setupAssistant_finish_allGood()
			: m.setupAssistant_finish_needsAttention()}
/>

{#if loading}
	<div class="flex justify-center py-8">
		<Loader2 class="h-8 w-8 animate-spin text-primary" />
	</div>
{:else if error}
	<div class="alert text-sm alert-error" role="alert">{error}</div>
{:else}
	<ul class="space-y-2">
		{#each checks as item, index (index)}
			<li class="flex items-center gap-3 rounded-lg border border-base-300 p-3">
				{#if item.status === 'ok'}
					<CheckCircle2 class="h-5 w-5 shrink-0 text-success" />
				{:else if item.status === 'warning'}
					<AlertTriangle class="h-5 w-5 shrink-0 text-warning" />
				{:else}
					<XCircle class="h-5 w-5 shrink-0 text-error" />
				{/if}
				<div class="min-w-0">
					<p>{describe(item)}</p>
					{#if item.detail}
						<p class="text-xs break-words text-base-content/60">{item.detail}</p>
					{/if}
				</div>
				{#if item.status !== 'ok'}
					<button
						type="button"
						class="btn ml-auto btn-sm"
						onclick={() =>
							item.step === 'indexers' ? onFinish(INDEXER_SETTINGS) : onGoTo(item.step)}
					>
						{m.setupAssistant_finish_fix()}
					</button>
				{/if}
			</li>
		{/each}
	</ul>
{/if}

{#if installCountQuestion}
	<InstallCountQuestion payload={installCountQuestion} />
{/if}

<footer class="flex flex-wrap items-center gap-2 border-t border-base-300 pt-4">
	<button type="button" class="btn btn-ghost" onclick={onBack}>
		{m.setupAssistant_back()}
	</button>
	<div class="ml-auto flex flex-wrap gap-2">
		<button type="button" class="btn btn-ghost" onclick={check} disabled={loading}>
			<RefreshCw class="h-4 w-4" />
			{m.setupAssistant_finish_again()}
		</button>
		<a
			href={resolvePath('/')}
			class="btn btn-primary"
			onclick={(event) => {
				event.preventDefault();
				onFinish();
			}}
		>
			{m.setupAssistant_finish_open()}
		</a>
	</div>
</footer>
