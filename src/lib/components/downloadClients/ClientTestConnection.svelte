<script lang="ts">
	import { Loader2, TriangleAlert, XCircle } from '@lucide/svelte';
	import { TestResult } from '#lib/components/ui/modal/index.js';
	import { describeUnreachableFolders } from '#lib/downloadClients/unreachableFolders.js';
	import type { ConnectionTestResult } from '#lib/types/downloadClient.js';
	import * as m from '#lib/paraglide/messages.js';

	interface Props {
		testing: boolean;
		testResult: ConnectionTestResult | null;
		saving: boolean;
		error: string | null;
		isFormValid: boolean;
		mode: 'add' | 'edit';
		onTest: () => void;
		onSave: () => void;
		onClose: () => void;
		onDelete?: () => void;
	}

	let {
		testing,
		testResult = null,
		saving,
		error = null,
		isFormValid,
		mode,
		onTest,
		onSave,
		onClose,
		onDelete
	}: Props = $props();

	const folderWarnings = $derived(
		describeUnreachableFolders(testResult?.details?.unreachableFolders)
	);
	const successDetails = $derived(
		testResult?.greeting
			? m.nntp_greeting({ greeting: testResult.greeting })
			: testResult?.details
				? [
						m.downloadClients_testVersion({
							version: testResult.details.version ?? '',
							api: testResult.details.apiVersion ?? ''
						}),
						testResult.details.savePath
							? m.downloadClients_testSavePath({ path: testResult.details.savePath })
							: null
					]
						.filter(Boolean)
						.join(' | ')
				: undefined
	);
</script>

{#if error}
	<div class="mt-6 alert alert-error">
		<XCircle class="h-5 w-5" />
		<div>
			<div class="font-medium">{m.common_failedToSave()}</div>
			<div class="text-sm opacity-80">{error}</div>
		</div>
	</div>
{/if}

<TestResult result={testResult} {successDetails} />

{#if folderWarnings.length > 0}
	<div class="mt-3 alert alert-warning" role="alert">
		<TriangleAlert class="h-5 w-5 shrink-0" />
		<div class="min-w-0 space-y-1 text-sm wrap-anywhere">
			{#each folderWarnings as line (line)}
				<p>{line}</p>
			{/each}
		</div>
	</div>
{/if}

<div class="modal-action">
	{#if mode === 'edit' && onDelete}
		<button class="btn mr-auto btn-outline btn-error" onclick={onDelete}>
			{m.common_delete()}
		</button>
	{/if}

	<button class="btn btn-ghost" onclick={onTest} disabled={testing || saving || !isFormValid}>
		{#if testing}
			<Loader2 class="h-4 w-4 animate-spin" />
		{/if}
		{m.action_test()}
	</button>

	<button class="btn btn-ghost" onclick={onClose}>{m.action_cancel()}</button>

	<button class="btn btn-primary" onclick={onSave} disabled={saving || testing || !isFormValid}>
		{#if saving}
			<Loader2 class="h-4 w-4 animate-spin" />
		{/if}
		{m.action_save()}
	</button>
</div>
