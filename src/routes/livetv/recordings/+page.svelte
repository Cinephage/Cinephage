<script lang="ts">
	import { onMount } from 'svelte';
	import { CircleDot, Clock, Download, Loader2, Repeat, Trash2 } from '@lucide/svelte';
	import * as m from '#lib/paraglide/messages.js';
	import { getLocale } from '#lib/paraglide/runtime.js';
	import {
		recordingFileUrl,
		removeRecording,
		removeRecordingRule,
		stopRecording
	} from '#lib/api/recordings.js';
	import RecordChannelModal from '#lib/components/livetv/RecordChannelModal.svelte';
	import RecordingSettingsForm from '#lib/components/livetv/RecordingSettingsForm.svelte';
	import { ConfirmationModal } from '#lib/components/ui/modal/index.js';
	import { SettingsPage, SettingsSection } from '#lib/components/ui/settings/index.js';
	import { recordings } from '#lib/stores/recordings.svelte.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import { formatBytes } from '#lib/utils/format.js';
	import {
		RECORDING_PROBLEMS,
		type Recording,
		type RecordingProblem
	} from '#lib/shared/recordings.js';

	const REFRESH_MS = 10_000;
	const PROBLEMS: Record<RecordingProblem, () => string> = {
		busy: m.recordings_problem_busy,
		missed: m.recordings_problem_missed,
		no_folder: m.recordings_problem_no_folder,
		disk_full: m.recordings_problem_disk_full,
		no_channel: m.recordings_problem_no_channel,
		no_data: m.recordings_problem_no_data
	};

	let busy = $state(false);
	let adding = $state(false);
	let deleting = $state.raw<Recording | null>(null);

	const overview = $derived(recordings.overview);
	const isPending = ({ status }: Recording) => status === 'scheduled' || status === 'recording';
	const upcoming = $derived(overview?.recordings.filter(isPending) ?? []);
	const past = $derived(
		overview?.recordings.filter((recording) => !isPending(recording)).toReversed() ?? []
	);

	const showError = (error: unknown) =>
		toasts.error(error instanceof Error ? error.message : String(error));

	onMount(() => {
		recordings.load().catch(showError);
		// The next refresh tries again: no need to say so every time.
		const timer = setInterval(() => recordings.load().catch(() => {}), REFRESH_MS);
		return () => clearInterval(timer);
	});

	async function run(action: () => Promise<unknown>) {
		busy = true;
		try {
			await action();
			await recordings.load();
		} catch (error) {
			showError(error);
		} finally {
			busy = false;
		}
	}

	const problem = (error: string) =>
		RECORDING_PROBLEMS.includes(error as RecordingProblem)
			? PROBLEMS[error as RecordingProblem]()
			: error;

	const dayAndTime = new Intl.DateTimeFormat(getLocale(), {
		weekday: 'short',
		day: 'numeric',
		month: 'short',
		hour: 'numeric',
		minute: '2-digit'
	});
	const time = new Intl.DateTimeFormat(getLocale(), { hour: 'numeric', minute: '2-digit' });
	const when = ({ startTime, endTime }: Recording) =>
		`${dayAndTime.format(new Date(startTime))} – ${time.format(new Date(endTime))}`;
</script>

<svelte:head>
	<title>{m.nav_recordings()} - Cinephage</title>
</svelte:head>

{#snippet description(recording: Recording)}
	<div class="min-w-0 flex-1">
		<div class="text-sm font-medium">
			{recording.title}
			{#if recording.episode || recording.episodeTitle}
				<span class="font-normal text-base-content/70">
					{[recording.episode, recording.episodeTitle].filter(Boolean).join(' · ')}
				</span>
			{/if}
		</div>
		<div class="text-xs text-base-content/60">
			{recording.channelName} · {when(recording)}
			{#if recording.size > 0}· {formatBytes(recording.size)}{/if}
		</div>
		{#if recording.status === 'failed'}
			<div class="text-xs text-error">{problem(recording.error ?? 'no_data')}</div>
		{:else if recording.error}
			<div class="text-xs text-warning">
				{recording.status === 'completed'
					? m.recordings_incomplete({ reason: problem(recording.error) })
					: problem(recording.error)}
			</div>
		{/if}
		{#if recording.cuts > 0}
			<div class="text-xs text-warning">{m.recordings_cuts({ count: recording.cuts })}</div>
		{/if}
	</div>
{/snippet}

<SettingsPage title={m.nav_recordings()} subtitle={m.recordings_subtitle()}>
	{#if !overview}
		<div class="flex items-center gap-2 text-sm text-base-content/60">
			<Loader2 class="h-4 w-4 animate-spin" />
			{m.common_loading()}
		</div>
	{:else}
		<SettingsSection title={m.recordings_upcoming()}>
			{#snippet actions()}
				<button
					class="btn gap-1.5 btn-primary btn-sm"
					disabled={!overview.settings.folder}
					title={overview.settings.folder ? undefined : m.recordings_chooseFolder()}
					onclick={() => (adding = true)}
				>
					<CircleDot class="h-4 w-4" />
					{m.recordings_manual()}
				</button>
			{/snippet}

			{#if !overview.settings.folder}
				<p class="text-sm text-warning">{m.recordings_chooseFolder()}</p>
			{:else if upcoming.length === 0}
				<p class="text-sm text-base-content/60">{m.recordings_upcomingEmpty()}</p>
			{/if}
			<ul class="divide-y divide-base-content/10">
				{#each upcoming as recording (recording.id)}
					<li class="flex flex-wrap items-start gap-3 py-3 first:pt-0 last:pb-0">
						{#if recording.status === 'recording'}
							<CircleDot
								class="mt-0.5 h-4 w-4 animate-pulse text-error"
								aria-label={m.recordings_now()}
							/>
						{:else}
							<Clock
								class="mt-0.5 h-4 w-4 text-base-content/50"
								aria-label={m.recordings_planned()}
							/>
						{/if}
						{@render description(recording)}
						{#if recording.conflict}
							<span class="badge badge-sm badge-warning" title={m.recordings_conflictHint()}>
								{m.recordings_conflict()}
							</span>
						{/if}
						{#if recording.status === 'recording'}
							<button
								class="btn btn-outline btn-xs"
								disabled={busy}
								onclick={() => run(() => stopRecording(recording.id))}
							>
								{m.recordings_stop()}
							</button>
						{:else}
							<button
								class="btn btn-ghost btn-xs"
								disabled={busy}
								onclick={() => run(() => removeRecording(recording.id))}
							>
								{m.action_cancel()}
							</button>
						{/if}
					</li>
				{/each}
			</ul>
		</SettingsSection>

		<SettingsSection title={m.recordings_done()}>
			{#if past.length === 0}
				<p class="text-sm text-base-content/60">{m.recordings_doneEmpty()}</p>
			{/if}
			<ul class="divide-y divide-base-content/10">
				{#each past as recording (recording.id)}
					<li class="flex flex-wrap items-start gap-3 py-3 first:pt-0 last:pb-0">
						{@render description(recording)}
						{#if recording.fileName}
							<a
								class="btn btn-ghost btn-xs"
								href={recordingFileUrl(recording.id)}
								download={recording.fileName}
								data-sveltekit-reload
								aria-label={m.action_download()}
								title={m.action_download()}
							>
								<Download class="h-3.5 w-3.5" />
							</a>
						{/if}
						<button
							class="btn btn-ghost text-error btn-xs"
							disabled={busy}
							aria-label={m.action_delete()}
							title={m.action_delete()}
							onclick={() =>
								recording.fileName
									? (deleting = recording)
									: run(() => removeRecording(recording.id))}
						>
							<Trash2 class="h-3.5 w-3.5" />
						</button>
					</li>
				{/each}
			</ul>
		</SettingsSection>

		{#if overview.rules.length > 0}
			<SettingsSection title={m.recordings_rules()} description={m.recordings_rulesDescription()}>
				<ul class="divide-y divide-base-content/10 text-sm">
					{#each overview.rules as rule (rule.id)}
						<li class="flex items-center gap-3 py-1.5">
							<Repeat class="h-4 w-4 text-base-content/50" />
							<span class="min-w-0 flex-1 truncate">
								{rule.title}
								<span class="text-xs text-base-content/60">{rule.channelName}</span>
							</span>
							<button
								class="btn btn-ghost btn-xs"
								disabled={busy}
								onclick={() => run(() => removeRecordingRule(rule.id))}
							>
								{m.action_remove()}
							</button>
						</li>
					{/each}
				</ul>
			</SettingsSection>
		{/if}

		<RecordingSettingsForm settings={overview.settings} onSaved={() => recordings.load()} />
	{/if}
</SettingsPage>

{#if adding}
	<RecordChannelModal onScheduled={() => recordings.load()} onClose={() => (adding = false)} />
{/if}

<ConfirmationModal
	open={deleting !== null}
	title={m.recordings_delete()}
	message={m.recordings_deleteMessage({ title: deleting?.title ?? '' })}
	confirmLabel={m.action_delete()}
	confirmVariant="error"
	loading={busy}
	onConfirm={() =>
		deleting &&
		run(async () => {
			await removeRecording(deleting!.id);
			deleting = null;
		})}
	onCancel={() => (deleting = null)}
/>
