<script lang="ts">
	import { Loader2 } from '@lucide/svelte';
	import * as m from '#lib/paraglide/messages.js';
	import { FormInput } from '#lib/components/ui/form/index.js';
	import { ConfirmationModal } from '#lib/components/ui/modal/index.js';
	import { SettingsPage, SettingsSection } from '#lib/components/ui/settings/index.js';
	import SeerrImportReportView from '#lib/components/seerr-import/SeerrImportReportView.svelte';
	import { applySeerrImport, previewSeerrImport } from '#lib/api/seerr-import.js';
	import type { SeerrImportReport } from '#lib/shared/seerr-import.js';

	let fileName = $state('');
	let busy = $state<'preview' | 'import' | null>(null);
	let confirming = $state(false);
	let failure = $state<string | null>(null);
	/** The last report, with the file it is about. */
	let shown = $state.raw<{ file: string; report: SeerrImportReport } | null>(null);

	const file = $derived(fileName.trim());
	// Only what has just been looked at can be imported.
	const importable = $derived(
		shown !== null &&
			!shown.report.applied &&
			shown.file === file &&
			shown.report.requests.imported + shown.report.requests.unnamedBefore > 0
	);
	const confirmation = $derived.by(() => {
		if (!shown) return '';
		const { imported, unnamedBefore } = shown.report.requests;
		const message = m.seerrImport_confirmMessage({ file: shown.file, count: imported });
		return unnamedBefore > 0
			? `${message} ${m.seerrImport_confirmNames({ count: unnamedBefore })}`
			: message;
	});

	const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

	async function preview(event: SubmitEvent) {
		event.preventDefault();
		const asked = file;
		busy = 'preview';
		failure = null;
		shown = null;
		try {
			shown = { file: asked, report: await previewSeerrImport(asked) };
		} catch (error) {
			failure = messageOf(error);
		} finally {
			busy = null;
		}
	}

	async function start() {
		if (!shown) return;
		const asked = shown.file;
		confirming = false;
		busy = 'import';
		failure = null;
		try {
			shown = { file: asked, report: await applySeerrImport(asked) };
		} catch (error) {
			failure = messageOf(error);
		} finally {
			busy = null;
		}
	}
</script>

<svelte:head>
	<title>{m.seerrImport_title()}</title>
</svelte:head>

<SettingsPage title={m.seerrImport_title()} subtitle={m.seerrImport_subtitle()}>
	<SettingsSection
		title={m.seerrImport_fileSection()}
		description={m.seerrImport_fileSectionHelp()}
	>
		<p class="text-sm text-base-content/70">{m.seerrImport_fileHelp()}</p>
		<form class="space-y-3" onsubmit={preview}>
			<div class="max-w-sm">
				<FormInput
					id="seerr-file"
					label={m.seerrImport_fileName()}
					helpText={m.seerrImport_fileNameHelp()}
					placeholder="db.sqlite3"
					required
					disabled={busy !== null}
					bind:value={fileName}
				/>
			</div>
			{#if failure}
				<p class="text-sm text-error" role="alert">{failure}</p>
			{/if}
			<div class="flex gap-2">
				<button class="btn btn-primary btn-sm" disabled={busy !== null || !file}>
					{#if busy === 'preview'}<Loader2 class="h-4 w-4 animate-spin" />{/if}
					{m.seerrImport_preview()}
				</button>
				<button
					type="button"
					class="btn btn-primary btn-sm"
					disabled={busy !== null || !importable}
					onclick={() => (confirming = true)}
				>
					{#if busy === 'import'}<Loader2 class="h-4 w-4 animate-spin" />{/if}
					{m.action_import()}
				</button>
			</div>
		</form>
	</SettingsSection>

	{#if shown}
		<SeerrImportReportView file={shown.file} report={shown.report} />
	{/if}
</SettingsPage>

<ConfirmationModal
	open={confirming}
	title={m.seerrImport_confirmTitle()}
	message={confirmation}
	confirmLabel={m.action_import()}
	onConfirm={start}
	onCancel={() => (confirming = false)}
/>
