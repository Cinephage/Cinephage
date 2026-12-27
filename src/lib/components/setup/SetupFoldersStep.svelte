<script lang="ts">
	import { untrack } from 'svelte';
	import { CheckCircle2, FolderOpen } from '@lucide/svelte';
	import { createSetupFolders } from '#lib/api/setup.js';
	import { FolderBrowser } from '#lib/components/library/index.js';
	import * as m from '#lib/paraglide/messages.js';
	import type {
		SetupFolderError,
		SetupFolderKind,
		SetupFolderResult,
		SetupFolderSuggestion
	} from '#lib/setup/types.js';
	import SetupStepActions from './SetupStepActions.svelte';
	import SetupStepHeader from './SetupStepHeader.svelte';

	interface Props {
		suggestions: SetupFolderSuggestion[];
		onChanged: () => Promise<void>;
		onNext: () => void;
	}

	let { suggestions, onChanged, onNext }: Props = $props();

	const KIND_LABELS: Record<SetupFolderKind, () => string> = {
		movies: m.setupAssistant_kind_movies,
		series: m.setupAssistant_kind_series,
		'anime-movies': m.setupAssistant_kind_animeMovies,
		'anime-series': m.setupAssistant_kind_animeSeries,
		music: m.setupAssistant_kind_music
	};
	const ERROR_TEXTS: Record<SetupFolderError, () => string> = {
		forbidden: m.setupAssistant_folders_error_forbidden,
		'not-writable': m.setupAssistant_folders_error_notWritable,
		overlap: m.setupAssistant_folders_error_overlap,
		failed: m.setupAssistant_folders_error_failed
	};

	// What the user ticks and types; the suggestions only start it off.
	const rows = $state(
		untrack(() =>
			suggestions.map(({ kind, path, recommended }) => ({
				kind,
				path,
				suggestedPath: path,
				picked: recommended
			}))
		)
	);
	let results = $state<SetupFolderResult[]>([]);
	let monitorFound = $state(true);
	let browsing = $state<SetupFolderKind | null>(null);
	let busy = $state(false);
	let error = $state('');

	const suggestionOf = (kind: SetupFolderKind) => suggestions.find((entry) => entry.kind === kind);
	const isConfigured = (kind: SetupFolderKind) => suggestionOf(kind)?.configured ?? false;
	const toCreate = $derived(rows.filter((row) => row.picked && !isConfigured(row.kind)));
	const complete = $derived(
		toCreate.length === 0 && suggestions.some((suggestion) => suggestion.configured)
	);

	type Row = (typeof rows)[number];
	const isSuggestion = (row: Row) => row.path !== '' && row.path === row.suggestedPath;

	/** Films or series may already be there: found by us, or a folder the user chose. */
	const mayHoldVideos = (row: Row) =>
		row.kind !== 'music' &&
		row.path.trim() !== '' &&
		(!isSuggestion(row) || (suggestionOf(row.kind)?.exists ?? false));
	const asksAboutFound = $derived(toCreate.some(mayHoldVideos));

	function hint(row: Row): string {
		if (!isSuggestion(row)) return '';
		return suggestionOf(row.kind)?.exists
			? m.setupAssistant_folders_found()
			: m.setupAssistant_folders_willCreate();
	}

	async function save() {
		error = '';
		const folders = toCreate
			.map((row) => ({
				kind: row.kind,
				path: row.path.trim(),
				// A new folder keeps the usual setting: the question was not about it.
				monitorFound: mayHoldVideos(row) ? monitorFound : true
			}))
			.filter(({ path }) => path);
		if (folders.length === 0 || folders.length < toCreate.length) {
			error = m.setupAssistant_folders_noneSelected();
			return;
		}
		busy = true;
		try {
			results = await createSetupFolders(folders);
			await onChanged();
			if (results.every((result) => result.success)) onNext();
		} catch (cause) {
			error = cause instanceof Error ? cause.message : m.setupAssistant_folders_error_failed();
		} finally {
			busy = false;
		}
	}
</script>

<SetupStepHeader
	title={m.setupAssistant_folders_title()}
	intro={m.setupAssistant_folders_intro()}
/>

<ul class="space-y-2">
	{#each rows as row (row.kind)}
		{const label = $derived(KIND_LABELS[row.kind]())}
		{const configured = $derived(isConfigured(row.kind))}
		{const failure = $derived(
			results.find((result) => result.kind === row.kind && !result.success)
		)}
		<li class="rounded-lg border border-base-300 p-3">
			<div class="flex items-center gap-3">
				{#if configured}
					<CheckCircle2 class="h-5 w-5 shrink-0 text-success" />
					<span class="font-medium">{label}</span>
					<span class="ml-auto truncate font-mono text-sm text-base-content/70">
						{suggestionOf(row.kind)?.path}
					</span>
				{:else}
					<label class="flex cursor-pointer items-center gap-3 font-medium">
						<input
							type="checkbox"
							class="checkbox checkbox-sm checkbox-primary"
							bind:checked={row.picked}
							disabled={busy}
						/>
						{label}
					</label>
				{/if}
			</div>
			{#if !configured && row.picked}
				<div class="mt-3 flex gap-2">
					<input
						type="text"
						class={['input w-full font-mono input-sm', { 'input-error': failure }]}
						aria-label={m.setupAssistant_folders_pathLabel({ kind: label })}
						bind:value={row.path}
						disabled={busy}
					/>
					<button
						type="button"
						class="btn btn-sm"
						onclick={() => (browsing = browsing === row.kind ? null : row.kind)}
						disabled={busy}
					>
						<FolderOpen class="h-4 w-4" />
						{m.setupAssistant_folders_browse()}
					</button>
				</div>
				{#if failure}
					<p class="mt-2 text-sm text-error" role="alert">
						{ERROR_TEXTS[failure.error ?? 'failed']()}
						{#if failure.detail}
							<span class="block text-xs opacity-80">{failure.detail}</span>
						{/if}
					</p>
				{:else if hint(row)}
					<p class="mt-1 text-xs text-base-content/60">{hint(row)}</p>
				{/if}
				{#if browsing === row.kind}
					<div class="mt-3">
						<FolderBrowser
							value={suggestionOf(row.kind)?.exists ? row.path : '/'}
							onSelect={(path) => {
								row.path = path;
								browsing = null;
							}}
							onCancel={() => (browsing = null)}
						/>
					</div>
				{/if}
			{/if}
		</li>
	{/each}
</ul>

{#if asksAboutFound}
	<label class="flex cursor-pointer items-start gap-3 rounded-lg border border-base-300 p-3">
		<input
			type="checkbox"
			class="checkbox mt-0.5 checkbox-sm checkbox-primary"
			bind:checked={monitorFound}
			disabled={busy}
		/>
		<span>
			<span class="block font-medium">{m.setupAssistant_folders_monitorFound()}</span>
			<span class="block text-sm text-base-content/70">
				{m.setupAssistant_folders_monitorFoundHint()}
			</span>
		</span>
	</label>
{/if}

{#if error}
	<div class="alert text-sm alert-error" role="alert">{error}</div>
{/if}

<SetupStepActions
	{complete}
	{busy}
	action={m.setupAssistant_folders_save()}
	onAction={save}
	{onNext}
/>
