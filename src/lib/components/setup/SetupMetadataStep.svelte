<script lang="ts">
	import { CheckCircle2, ExternalLink } from '@lucide/svelte';
	import { updateTmdbSettings } from '#lib/api/settings.js';
	import { checkSetupMetadataKey, type MetadataKeyCheck } from '#lib/api/setup.js';
	import { FormInput } from '#lib/components/ui/form/index.js';
	import * as m from '#lib/paraglide/messages.js';
	import { readTmdbKey } from '#lib/setup/tmdb-key.js';
	import SetupStepActions from './SetupStepActions.svelte';
	import SetupStepHeader from './SetupStepHeader.svelte';

	interface Props {
		configured: boolean;
		onChanged: () => Promise<void>;
		onBack: () => void;
		onNext: () => void;
	}

	let { configured, onChanged, onBack, onNext }: Props = $props();

	const TMDB_SIGN_UP = 'https://www.themoviedb.org/signup';
	const TMDB_API_PAGE = 'https://www.themoviedb.org/settings/api';
	const ERROR_TEXTS: Record<Exclude<MetadataKeyCheck, 'valid'>, () => string> = {
		malformed: m.setupAssistant_metadata_error_malformed,
		refused: m.setupAssistant_metadata_error_refused,
		unreachable: m.setupAssistant_metadata_error_unreachable
	};

	let apiKey = $state('');
	let busy = $state(false);
	let error = $state('');

	async function save() {
		const key = readTmdbKey(apiKey);
		if (!key) return;
		busy = true;
		error = '';
		try {
			const result = await checkSetupMetadataKey(key);
			if (result !== 'valid') {
				error = ERROR_TEXTS[result]();
				return;
			}
			await updateTmdbSettings(key);
			await onChanged();
			onNext();
		} catch (cause) {
			error = cause instanceof Error ? cause.message : m.setupAssistant_connectFailed();
		} finally {
			busy = false;
		}
	}
</script>

<SetupStepHeader
	title={m.setupAssistant_metadata_title()}
	intro={m.setupAssistant_metadata_intro()}
/>

{#if configured}
	<p class="flex items-center gap-2">
		<CheckCircle2 class="h-5 w-5 text-success" />
		{m.setupAssistant_metadata_configured()}
	</p>
{:else}
	<ol class="list-decimal space-y-2 pl-5">
		<li>
			<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- external page -->
			<a href={TMDB_SIGN_UP} target="_blank" rel="noopener noreferrer" class="link">
				{m.setupAssistant_metadata_step1()}
				<ExternalLink class="inline h-3.5 w-3.5" />
			</a>
		</li>
		<li>
			<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- external page -->
			<a href={TMDB_API_PAGE} target="_blank" rel="noopener noreferrer" class="link">
				{m.setupAssistant_metadata_step2()}
				<ExternalLink class="inline h-3.5 w-3.5" />
			</a>
			<p class="text-sm text-base-content/70">{m.setupAssistant_metadata_step2Help()}</p>
		</li>
		<li>{m.setupAssistant_metadata_step3()}</li>
	</ol>
	<form
		onsubmit={(event) => {
			event.preventDefault();
			void save();
		}}
	>
		<FormInput
			id="setup-metadata-key"
			label={m.setupAssistant_metadata_keyLabel()}
			bind:value={apiKey}
			{error}
			size="md"
		/>
	</form>
{/if}

<SetupStepActions
	complete={configured}
	{busy}
	action={m.setupAssistant_metadata_save()}
	actionDisabled={!apiKey.trim()}
	onAction={save}
	{onBack}
	{onNext}
/>
