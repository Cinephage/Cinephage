<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import {
		getRequestSettings,
		type RequestSettings,
		type UserRequestSettings
	} from '#lib/api/requests.js';
	import { getScoringProfiles, type ScoringProfileSummary } from '#lib/api/settings.js';
	import {
		DESIRED_QUALITIES,
		DESIRED_QUALITY_LABELS,
		type DesiredQuality
	} from '#lib/types/library.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import CeilingWarning from './CeilingWarning.svelte';
	import SelectableProfiles from './SelectableProfiles.svelte';
	import SelectableResolutions from './SelectableResolutions.svelte';

	interface Props {
		settings: UserRequestSettings;
		saving: boolean;
		onupdate: (update: Partial<UserRequestSettings>) => void;
	}

	let { settings, saving, onupdate }: Props = $props();

	let global = $state<RequestSettings | null>(null);
	let profiles = $state<ScoringProfileSummary[]>([]);

	const ceiling = $derived.by((): DesiredQuality | null => {
		const effective = settings.maxResolution ?? global?.maxResolution ?? null;
		return effective === 'none' ? null : effective;
	});

	$effect(() => {
		void load();
	});

	async function load() {
		try {
			const [response, profileResponse] = await Promise.all([
				getRequestSettings(),
				getScoringProfiles('video')
			]);
			profiles = [...profileResponse.profiles].sort((a, b) => a.name.localeCompare(b.name));
			global = response.settings;
		} catch {
			toasts.error(m.requests_errorLoad());
		}
	}
</script>

{#snippet source(
	id: string,
	label: string,
	hint: string,
	own: boolean,
	onpick: (own: boolean) => void
)}
	<label class="mb-2 block text-sm font-medium" for={id}>{label}</label>
	<select
		{id}
		class="select-bordered select w-56 select-sm"
		disabled={saving}
		value={own ? 'own' : 'inherit'}
		onchange={(e) => onpick(e.currentTarget.value === 'own')}
	>
		<option value="inherit">{m.requestsSettings_userAutoApproveInherit()}</option>
		<option value="own">{m.requestsSettings_userOwnList()}</option>
	</select>
	<p class="mt-1.5 text-xs text-base-content/45">{hint}</p>
{/snippet}

{#if global}
	<div>
		{@render source(
			'user-request-profiles',
			m.requestsSettings_selectableProfiles(),
			m.requestsSettings_selectableProfilesHint(),
			settings.selectableScoringProfileIds !== null,
			(own) =>
				onupdate({
					selectableScoringProfileIds: own ? (global?.selectableScoringProfileIds ?? []) : null
				})
		)}
		{#if settings.selectableScoringProfileIds}
			<div class="mt-3">
				<SelectableProfiles
					{profiles}
					selected={settings.selectableScoringProfileIds}
					disabled={saving}
					onchange={(selected) => onupdate({ selectableScoringProfileIds: selected })}
				/>
			</div>
		{/if}
	</div>

	<div>
		{@render source(
			'user-request-resolutions',
			m.requestsSettings_selectableResolutions(),
			m.requestsSettings_selectableResolutionsHint(),
			settings.selectableResolutions !== null,
			(own) =>
				onupdate({ selectableResolutions: own ? (global?.selectableResolutions ?? []) : null })
		)}
		{#if settings.selectableResolutions}
			<div class="mt-3">
				<SelectableResolutions
					selected={settings.selectableResolutions}
					{ceiling}
					disabled={saving}
					onchange={(selected) => onupdate({ selectableResolutions: selected })}
				/>
			</div>
		{/if}
	</div>

	<div>
		<label class="mb-2 block text-sm font-medium" for="user-request-ceiling">
			{m.requestsSettings_maxResolution()}
		</label>
		<select
			id="user-request-ceiling"
			class="select-bordered select w-56 select-sm"
			disabled={saving}
			value={settings.maxResolution ?? 'inherit'}
			onchange={(e) => {
				const picked = e.currentTarget.value;
				onupdate({
					maxResolution: picked === 'inherit' ? null : (picked as DesiredQuality | 'none')
				});
			}}
		>
			<option value="inherit">{m.requestsSettings_userAutoApproveInherit()}</option>
			<option value="none">{m.library_maxResolutionNone()}</option>
			{#each DESIRED_QUALITIES as resolution (resolution)}
				<option value={resolution}>{DESIRED_QUALITY_LABELS[resolution]}</option>
			{/each}
		</select>
		<p class="mt-1.5 text-xs text-base-content/45">{m.requestsSettings_maxResolutionHint()}</p>
		<CeilingWarning {profiles} {ceiling} />
	</div>
{/if}
