<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import { Loader2 } from '@lucide/svelte';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import { SettingsPage, SettingsSection } from '#lib/components/ui/settings/index.js';
	import { ToggleSetting } from '#lib/components/ui/modal/index.js';
	import {
		getRequestSettings,
		saveRequestSettings,
		type RequestSettings
	} from '#lib/api/requests.js';
	import { getScoringProfiles, type ScoringProfileSummary } from '#lib/api/settings.js';
	import {
		DESIRED_QUALITIES,
		DESIRED_QUALITY_LABELS,
		type DesiredQuality
	} from '#lib/types/library.js';

	let loading = $state(true);
	let saving = $state(false);
	let settings = $state<RequestSettings | null>(null);
	let profiles = $state<ScoringProfileSummary[]>([]);

	$effect(() => {
		void load();
	});

	async function load() {
		loading = true;
		try {
			const [response, profileResponse] = await Promise.all([
				getRequestSettings(),
				getScoringProfiles('video')
			]);
			settings = response.settings;
			profiles = [...profileResponse.profiles].sort((a, b) => a.name.localeCompare(b.name));
		} catch {
			toasts.error(m.requests_errorLoad());
		} finally {
			loading = false;
		}
	}

	async function save() {
		if (!settings) return;
		saving = true;
		try {
			// Drop picks whose profile was deleted since they were saved.
			const knownIds = new Set(profiles.map((p) => p.id));
			settings.selectableScoringProfileIds = settings.selectableScoringProfileIds.filter((id) =>
				knownIds.has(id)
			);
			const response = await saveRequestSettings(settings);
			settings = response.settings;
			toasts.success(m.requestsSettings_saved());
		} catch (error) {
			toasts.error(error instanceof Error ? error.message : m.requests_errorGeneric());
		} finally {
			saving = false;
		}
	}

	function toggleSelectableProfile(id: string) {
		if (!settings) return;
		const current = settings.selectableScoringProfileIds;
		settings.selectableScoringProfileIds = current.includes(id)
			? current.filter((existing) => existing !== id)
			: [...current, id];
	}

	function toggleSelectableResolution(resolution: DesiredQuality) {
		if (!settings) return;
		const current = settings.selectableResolutions;
		settings.selectableResolutions = current.includes(resolution)
			? current.filter((existing) => existing !== resolution)
			: [...current, resolution];
	}

	function quotaValue(value: number | null): string {
		return value === null ? '' : String(value);
	}

	function quotaInput(value: string): number | null {
		const parsed = Number(value);
		return value === '' || !Number.isFinite(parsed) ? null : Math.max(0, Math.floor(parsed));
	}
</script>

<svelte:head>
	<title>{m.requestsSettings_title()}</title>
</svelte:head>

<SettingsPage title={m.requestsSettings_title()} subtitle={m.requestsSettings_subtitle()}>
	{#snippet actions()}
		<button
			type="button"
			class="btn gap-1.5 btn-primary btn-sm"
			disabled={saving || loading}
			onclick={save}
		>
			{#if saving}
				<Loader2 class="h-4 w-4 animate-spin" />
			{/if}
			{m.action_save()}
		</button>
	{/snippet}

	{#if loading || !settings}
		<div class="flex items-center justify-center py-16">
			<Loader2 class="h-6 w-6 animate-spin text-base-content/40" />
		</div>
	{:else}
		<SettingsSection title={m.requestsSettings_enabled()}>
			<ToggleSetting
				checked={settings.requestsEnabled}
				label={m.requestsSettings_enabled()}
				description={m.requestsSettings_enabledHint()}
				onchange={() => {
					settings!.requestsEnabled = !settings!.requestsEnabled;
				}}
			/>
		</SettingsSection>

		<SettingsSection
			title={m.requestsSettings_autoApprove()}
			description={m.requestsSettings_autoApproveHint()}
		>
			<div class="space-y-3">
				<ToggleSetting
					checked={settings.autoApprove.movie}
					label={m.requestsSettings_autoApproveMovies()}
					onchange={() => {
						settings!.autoApprove.movie = !settings!.autoApprove.movie;
					}}
				/>
				<ToggleSetting
					checked={settings.autoApprove.series}
					label={m.requestsSettings_autoApproveSeries()}
					onchange={() => {
						settings!.autoApprove.series = !settings!.autoApprove.series;
					}}
				/>
				<ToggleSetting
					checked={settings.autoApprove.music}
					label={m.requestsSettings_autoApproveMusic()}
					onchange={() => {
						settings!.autoApprove.music = !settings!.autoApprove.music;
					}}
				/>
			</div>
		</SettingsSection>

		<SettingsSection
			title={m.requestsSettings_selectableProfiles()}
			description={m.requestsSettings_selectableProfilesHint()}
		>
			{#if profiles.length === 0}
				<p class="text-sm text-base-content/50">{m.requestsSettings_noProfiles()}</p>
			{:else}
				<div class="grid gap-2 sm:grid-cols-2">
					{#each profiles as profile (profile.id)}
						<label
							class="flex cursor-pointer items-start gap-2.5 rounded-lg border border-base-content/10 px-3 py-2.5 hover:border-base-content/20"
						>
							<input
								type="checkbox"
								class="checkbox mt-0.5 checkbox-sm checkbox-primary"
								checked={settings.selectableScoringProfileIds.includes(profile.id)}
								onchange={() => toggleSelectableProfile(profile.id)}
							/>
							<span class="min-w-0">
								<span class="flex items-center gap-1.5 text-sm font-medium">
									{profile.name}
									{#if profile.isDefault}
										<span class="badge badge-ghost badge-xs">{m.requests_profileDefault()}</span>
									{/if}
								</span>
								{#if profile.description}
									<span class="mt-0.5 block text-xs text-base-content/50">
										{profile.description}
									</span>
								{/if}
							</span>
						</label>
					{/each}
				</div>
			{/if}
		</SettingsSection>

		<SettingsSection
			title={m.requestsSettings_selectableResolutions()}
			description={m.requestsSettings_selectableResolutionsHint()}
		>
			<div class="flex flex-wrap gap-x-6 gap-y-2">
				{#each DESIRED_QUALITIES as resolution (resolution)}
					<label class="flex cursor-pointer items-center gap-2.5 text-sm">
						<input
							type="checkbox"
							class="checkbox checkbox-sm checkbox-primary"
							checked={settings.selectableResolutions.includes(resolution)}
							onchange={() => toggleSelectableResolution(resolution)}
						/>
						{DESIRED_QUALITY_LABELS[resolution]}
					</label>
				{/each}
			</div>
		</SettingsSection>

		<SettingsSection title={m.requestsSettings_defaultQuotas()}>
			<div class="grid gap-5 sm:grid-cols-3">
				<div>
					<p class="mb-2 text-sm font-medium">{m.requestsSettings_movieQuota()}</p>
					<div class="flex items-center gap-2">
						<input
							type="number"
							min="0"
							class="input-bordered input w-24 input-sm"
							placeholder="∞"
							aria-label={m.requestsSettings_quotaLimit()}
							value={quotaValue(settings.defaultQuotas.movie.limit)}
							oninput={(e) =>
								(settings!.defaultQuotas.movie.limit = quotaInput(e.currentTarget.value))}
						/>
						<span class="text-xs text-base-content/45">{m.requestsSettings_quotaPer()}</span>
						<input
							type="number"
							min="1"
							class="input-bordered input w-20 input-sm"
							placeholder="days"
							aria-label={m.requestsSettings_quotaDays()}
							value={quotaValue(settings.defaultQuotas.movie.days)}
							oninput={(e) =>
								(settings!.defaultQuotas.movie.days = quotaInput(e.currentTarget.value))}
						/>
					</div>
					<p class="mt-1.5 text-xs text-base-content/45">
						{m.requestsSettings_quotaUnlimitedValue()}
					</p>
				</div>
				<div>
					<p class="mb-2 text-sm font-medium">{m.requestsSettings_tvQuota()}</p>
					<div class="flex items-center gap-2">
						<input
							type="number"
							min="0"
							class="input-bordered input w-24 input-sm"
							placeholder="∞"
							aria-label={m.requestsSettings_quotaLimit()}
							value={quotaValue(settings.defaultQuotas.tv.limit)}
							oninput={(e) =>
								(settings!.defaultQuotas.tv.limit = quotaInput(e.currentTarget.value))}
						/>
						<span class="text-xs text-base-content/45">{m.requestsSettings_quotaPer()}</span>
						<input
							type="number"
							min="1"
							class="input-bordered input w-20 input-sm"
							placeholder="days"
							aria-label={m.requestsSettings_quotaDays()}
							value={quotaValue(settings.defaultQuotas.tv.days)}
							oninput={(e) => (settings!.defaultQuotas.tv.days = quotaInput(e.currentTarget.value))}
						/>
					</div>
					<div class="mt-2 flex items-center gap-2">
						<select class="select-bordered select select-xs" bind:value={settings.tvQuotaUnit}>
							<option value="episodes">{m.requestsSettings_tvUnitEpisodes()}</option>
							<option value="seasons">{m.requestsSettings_tvUnitSeasons()}</option>
						</select>
						<span class="text-xs text-base-content/45">{m.requestsSettings_tvUnit()}</span>
					</div>
				</div>
				<div>
					<p class="mb-2 text-sm font-medium">{m.requestsSettings_musicQuota()}</p>
					<div class="flex items-center gap-2">
						<input
							type="number"
							min="0"
							class="input-bordered input w-24 input-sm"
							placeholder="∞"
							aria-label={m.requestsSettings_quotaLimit()}
							value={quotaValue(settings.defaultQuotas.music.limit)}
							oninput={(e) =>
								(settings!.defaultQuotas.music.limit = quotaInput(e.currentTarget.value))}
						/>
						<span class="text-xs text-base-content/45">{m.requestsSettings_quotaPer()}</span>
						<input
							type="number"
							min="1"
							class="input-bordered input w-20 input-sm"
							placeholder="days"
							aria-label={m.requestsSettings_quotaDays()}
							value={quotaValue(settings.defaultQuotas.music.days)}
							oninput={(e) =>
								(settings!.defaultQuotas.music.days = quotaInput(e.currentTarget.value))}
						/>
					</div>
					<p class="mt-1.5 text-xs text-base-content/45">
						{m.requestsSettings_quotaUnlimitedValue()}
					</p>
				</div>
			</div>
		</SettingsSection>

		<SettingsSection title={m.requestsSettings_lifetime()}>
			<div class="grid gap-5 sm:grid-cols-2">
				<div>
					<p class="mb-2 text-sm font-medium">{m.requestsSettings_ttl()}</p>
					<div class="flex items-center gap-2">
						<input
							type="number"
							min="0"
							class="input-bordered input w-20 input-sm"
							bind:value={settings.pendingTtlDays}
						/>
						<span class="text-xs text-base-content/45">{m.requestsSettings_quotaDays()}</span>
					</div>
					<p class="mt-1.5 text-xs text-base-content/45">{m.requestsSettings_ttlHint()}</p>
				</div>
				<div>
					<p class="mb-2 text-sm font-medium">{m.requestsSettings_cooldown()}</p>
					<div class="flex items-center gap-2">
						<input
							type="number"
							min="0"
							class="input-bordered input w-20 input-sm"
							bind:value={settings.reRequestCooldownDays}
						/>
						<span class="text-xs text-base-content/45">{m.requestsSettings_quotaDays()}</span>
					</div>
					<p class="mt-1.5 text-xs text-base-content/45">{m.requestsSettings_cooldownHint()}</p>
				</div>
			</div>
		</SettingsSection>
	{/if}
</SettingsPage>
