<script lang="ts">
	import { goto, refreshAll } from '$app/navigation';
	import { updateSetupState } from '#lib/api/setup.js';
	import {
		SetupDownloadsStep,
		SetupFinishStep,
		SetupFoldersStep,
		SetupMediaServerStep,
		SetupMetadataStep
	} from '#lib/components/setup/index.js';
	import { LanguageSelector } from '#lib/components/ui/index.js';
	import * as m from '#lib/paraglide/messages.js';
	import { withBase } from '#lib/paths.js';
	import { SETUP_STEPS, type SetupStep } from '#lib/setup/types.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import { resolvePath } from '#lib/utils/routing.js';

	let { data }: import('./$types').PageProps = $props();

	const overview = $derived(data.overview);
	// Reopened after it was finished, the assistant starts over from the first step.
	let step = $derived<SetupStep>(data.overview.status === 'done' ? 'folders' : data.overview.step);
	const position = $derived(SETUP_STEPS.indexOf(step));

	const STEP_LABELS: Record<SetupStep, () => string> = {
		folders: m.setupAssistant_step_folders,
		downloads: m.setupAssistant_step_downloads,
		'media-server': m.setupAssistant_step_mediaServer,
		metadata: m.setupAssistant_step_metadata,
		finish: m.setupAssistant_step_finish
	};

	async function remember(next: SetupStep, status: 'pending' | 'done') {
		try {
			await updateSetupState({ status, step: next });
		} catch (cause) {
			// Only the place in the assistant is lost; what was set up is saved.
			toasts.warning(m.setupAssistant_progressNotSaved(), {
				description: cause instanceof Error ? cause.message : undefined
			});
		}
	}

	async function goTo(next: SetupStep) {
		step = next;
		window.scrollTo({ top: 0 });
		// Going back over a finished setup does not reopen it on the dashboard.
		if (overview.status === 'pending') await remember(next, 'pending');
	}

	const goBack = () => goTo(SETUP_STEPS[Math.max(0, position - 1)]);
	const goNext = () => goTo(SETUP_STEPS[Math.min(SETUP_STEPS.length - 1, position + 1)]);

	async function reload() {
		const current = step;
		await refreshAll();
		step = current;
	}

	async function finish(path = '/') {
		await remember('finish', 'done');
		await goto(resolvePath(path), { refreshAll: true });
	}
</script>

<svelte:head>
	<title>{m.setupAssistant_pageTitle()}</title>
</svelte:head>

<div class="flex min-h-screen justify-center bg-base-200 p-4 sm:items-center">
	<main class="card w-full max-w-2xl bg-base-100 shadow-xl">
		<div class="card-body gap-5">
			<div class="flex flex-wrap items-center gap-3">
				<img
					src={withBase('/logo.png')}
					alt="Cinephage"
					class="h-10 w-10 rounded-lg object-contain"
				/>
				<LanguageSelector showLabel />
				<span class="ml-auto hidden text-sm text-base-content/70 sm:inline">
					{m.setupAssistant_progress({
						current: String(position + 1),
						total: String(SETUP_STEPS.length)
					})}
				</span>
				<a href={resolvePath('/')} class="btn ml-auto btn-ghost btn-sm sm:ml-0">
					{m.setupAssistant_leave()}
				</a>
			</div>

			<ol class="steps w-full text-xs">
				{#each SETUP_STEPS as id, index (id)}
					<li
						class={['step', { 'step-primary': index <= position }]}
						aria-current={id === step ? 'step' : undefined}
					>
						<!-- A phone only has room for the label of the current step. -->
						<span class={id === step ? '' : 'sr-only sm:not-sr-only'}>{STEP_LABELS[id]()}</span>
					</li>
				{/each}
			</ol>

			{#if step === 'folders'}
				<SetupFoldersStep suggestions={overview.folders} onChanged={reload} onNext={goNext} />
			{:else if step === 'downloads'}
				<SetupDownloadsStep {overview} onChanged={reload} onBack={goBack} onNext={goNext} />
			{:else if step === 'media-server'}
				<SetupMediaServerStep {overview} onChanged={reload} onBack={goBack} onNext={goNext} />
			{:else if step === 'metadata'}
				<SetupMetadataStep
					configured={overview.metadataConfigured}
					onChanged={reload}
					onBack={goBack}
					onNext={goNext}
				/>
			{:else}
				<SetupFinishStep
					askTelemetry={!data.telemetryAnswered}
					onTelemetryAnswered={reload}
					onBack={goBack}
					onGoTo={goTo}
					onFinish={finish}
				/>
			{/if}
		</div>
	</main>
</div>
