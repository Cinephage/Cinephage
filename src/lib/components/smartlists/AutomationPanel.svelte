<script lang="ts">
	import { Zap } from '@lucide/svelte';
	import * as m from '#lib/paraglide/messages.js';
	import type { SmartListMediaType } from '#lib/server/smartlists/types.js';
	import type { RootFolderBasic as RootFolder } from '#lib/types/downloadClient.js';

	interface ScoringProfile {
		id: string;
		name: string;
		mediaKind?: string | null;
	}

	interface Props {
		mediaType: SmartListMediaType;
		/** Music: the list's add scope (what adding a pick covers). */
		addScope?: 'track' | 'album' | 'artist';
		/** Music: true when the source can pick single songs (listening list). */
		allowTrackScope?: boolean;
		autoAddBehavior: 'disabled' | 'add_only' | 'add_and_search';
		autoAddLimit: number;
		rootFolderId: string;
		scoringProfileId: string;
		autoAddMonitored: boolean;
		rootFolders: RootFolder[];
		scoringProfiles: ScoringProfile[];
	}

	let {
		mediaType,
		addScope = $bindable('track'),
		allowTrackScope = false,
		autoAddBehavior = $bindable(),
		autoAddLimit = $bindable(10),
		rootFolderId = $bindable(),
		scoringProfileId = $bindable(),
		autoAddMonitored = $bindable(),
		rootFolders,
		scoringProfiles
	}: Props = $props();

	const availableRootFolders = $derived(
		rootFolders.filter((folder) => folder.mediaType === mediaType && !folder.readOnly)
	);

	// Video profiles and music profiles live in the same table but score
	// different things; only the matching kind is offered.
	const availableProfiles = $derived(
		scoringProfiles.filter((profile) =>
			mediaType === 'music' ? profile.mediaKind === 'music' : profile.mediaKind !== 'music'
		)
	);

	// An album-only source has no single-track unit: track scope behaves like album there.
	const effectiveScope = $derived(
		mediaType === 'music'
			? allowTrackScope
				? addScope
				: addScope === 'artist'
					? 'artist'
					: 'album'
			: null
	);

	const rootMissing = $derived(autoAddBehavior !== 'disabled' && !rootFolderId);

	// The per-refresh limit only caps single-track wants; albums and discographies bypass it.
	const trackLimitApplies = $derived(mediaType !== 'music' || effectiveScope === 'track');

	const scopeOptions = $derived.by(() => {
		const options: Array<{ value: 'track' | 'album' | 'artist'; label: string; hint: string }> = [
			{
				value: 'album',
				label: m.smartlists_scope_album(),
				hint: m.smartlists_scope_albumHint()
			},
			{
				value: 'artist',
				label: m.smartlists_scope_artist(),
				hint: m.smartlists_scope_artistHint()
			}
		];
		if (allowTrackScope) {
			options.unshift({
				value: 'track',
				label: m.smartlists_scope_track(),
				hint: m.smartlists_scope_trackHint()
			});
		}
		return options;
	});

	const modes = $derived.by(() => {
		const addHint =
			mediaType === 'music'
				? effectiveScope === 'artist'
					? m.smartlists_automation_modeAddHintArtist()
					: effectiveScope === 'album'
						? m.smartlists_automation_modeAddHintAlbum()
						: m.smartlists_automation_modeAddHintTrack()
				: m.smartlists_automation_modeAddHint();
		const searchHint =
			mediaType === 'music'
				? effectiveScope === 'artist'
					? m.smartlists_automation_modeSearchHintArtist()
					: effectiveScope === 'album'
						? m.smartlists_automation_modeSearchHintAlbum()
						: m.smartlists_automation_modeSearchHintTrack()
				: m.smartlists_automation_modeSearchHintVideo();
		return [
			{
				value: 'disabled' as const,
				label: m.smartlists_automation_modeOff(),
				hint: m.smartlists_automation_modeOffHint()
			},
			{
				value: 'add_only' as const,
				label: m.smartlists_settings_autoSearchAddOnly(),
				hint: addHint
			},
			{
				value: 'add_and_search' as const,
				label: m.smartlists_settings_autoSearchAddAndSearch(),
				hint: searchHint
			}
		];
	});

	function chooseMode(value: 'disabled' | 'add_only' | 'add_and_search') {
		autoAddBehavior = value;
		if (value === 'disabled') return;
		// An auto-add list needs somewhere to put items; take the first usable
		// folder of this media type when none (or a folder of another type) is picked.
		if (!availableRootFolders.some((folder) => folder.id === rootFolderId)) {
			rootFolderId = availableRootFolders[0]?.id ?? '';
		}
	}
</script>

<div class="rounded-lg border border-base-300 bg-base-100 p-4">
	<div class="mb-1 flex items-center gap-2 text-sm font-medium">
		<Zap class="h-4 w-4 text-primary" />
		{mediaType === 'music' ? m.smartlists_adds_title() : m.smartlists_automation_title()}
	</div>
	<p class="mb-3 text-xs text-base-content/60">
		{mediaType === 'music' ? m.smartlists_adds_subtitle() : m.smartlists_automation_subtitle()}
	</p>

	{#if mediaType === 'music'}
		<div class="mb-4 space-y-2" role="group" aria-label={m.smartlists_scope_short()}>
			{#each scopeOptions as option (option.value)}
				<button
					type="button"
					aria-pressed={effectiveScope === option.value}
					class="flex w-full cursor-pointer items-start gap-3 rounded-lg border px-3 py-2.5 text-left transition-colors {effectiveScope ===
					option.value
						? 'border-primary bg-primary/10'
						: 'border-base-300 bg-base-200/30 hover:bg-base-200/60'}"
					onclick={() => (addScope = option.value)}
				>
					<span
						class="mt-0.5 grid size-4 shrink-0 place-items-center rounded-full border {effectiveScope ===
						option.value
							? 'border-primary'
							: 'border-base-content/30'}"
					>
						{#if effectiveScope === option.value}
							<span class="size-2 rounded-full bg-primary"></span>
						{/if}
					</span>
					<span class="min-w-0 flex-1">
						<span class="block text-sm font-semibold">{option.label}</span>
						<span class="mt-0.5 block text-xs text-base-content/60">{option.hint}</span>
					</span>
				</button>
			{/each}
		</div>
		<div class="mb-2 text-xs font-medium tracking-wide text-base-content/60 uppercase">
			{m.smartlists_automation_title()}
		</div>
	{/if}

	<div class="space-y-2" role="group" aria-label={m.smartlists_automation_title()}>
		{#each modes as mode (mode.value)}
			<button
				type="button"
				aria-pressed={autoAddBehavior === mode.value}
				class="flex w-full cursor-pointer items-start gap-3 rounded-lg border px-3 py-2.5 text-left transition-colors {autoAddBehavior ===
				mode.value
					? 'border-primary bg-primary/10'
					: 'border-base-300 bg-base-200/30 hover:bg-base-200/60'}"
				onclick={() => chooseMode(mode.value)}
			>
				<span
					class="mt-0.5 grid size-4 shrink-0 place-items-center rounded-full border {autoAddBehavior ===
					mode.value
						? 'border-primary'
						: 'border-base-content/30'}"
				>
					{#if autoAddBehavior === mode.value}
						<span class="size-2 rounded-full bg-primary"></span>
					{/if}
				</span>
				<span class="min-w-0 flex-1">
					<span class="block text-sm font-semibold">{mode.label}</span>
					<span class="mt-0.5 block text-xs text-base-content/60">{mode.hint}</span>
				</span>
			</button>
		{/each}
	</div>

	{#if autoAddBehavior !== 'disabled'}
		<div
			class="mt-3 grid grid-cols-1 gap-4 rounded-lg border border-base-300 bg-base-200/30 p-3 sm:grid-cols-2"
		>
			<div class="form-control">
				<label class="label py-1" for="autoAddLimit">
					<span class="label-text text-xs font-medium text-base-content/60">
						{mediaType === 'music'
							? m.smartlists_automation_trackLimit()
							: m.smartlists_settings_autoAddLimit()}
					</span>
				</label>
				<input
					id="autoAddLimit"
					type="number"
					bind:value={autoAddLimit}
					min="1"
					max="500"
					disabled={!trackLimitApplies}
					class="input-bordered input w-full input-sm {trackLimitApplies ? '' : 'input-disabled'}"
				/>
				<p class="mt-1 text-xs text-base-content/60">
					{mediaType === 'music'
						? trackLimitApplies
							? m.smartlists_automation_trackLimitHint()
							: m.smartlists_automation_trackLimitUnused()
						: m.smartlists_settings_autoAddLimitHint()}
				</p>
			</div>

			<div class="form-control">
				<label class="label py-1" for="rootFolder">
					<span class="label-text text-xs font-medium text-base-content/60">
						{m.smartlists_automation_rootFolder()}
					</span>
				</label>
				<select
					id="rootFolder"
					bind:value={rootFolderId}
					class="select-bordered select w-full select-sm {rootMissing ? 'select-error' : ''}"
				>
					<option value="">{m.smartlists_settings_selectFolder()}</option>
					{#each availableRootFolders as folder (folder.id)}
						<option value={folder.id}>{folder.path}</option>
					{/each}
				</select>
				{#if availableRootFolders.length === 0}
					<p class="mt-1 text-xs text-warning">
						{m.smartlists_settings_noWritableRootFolders({
							mediaType:
								mediaType === 'movie'
									? m.common_movie()
									: mediaType === 'music'
										? m.nav_music()
										: m.settings_general_tv()
						})}
					</p>
				{:else if rootMissing}
					<p class="mt-1 text-xs text-warning">{m.smartlists_automation_rootMissing()}</p>
				{:else}
					<p class="mt-1 text-xs text-base-content/60">{m.smartlists_automation_rootHint()}</p>
				{/if}
			</div>

			<div class="form-control">
				<label class="label py-1" for="scoringProfile">
					<span class="label-text text-xs font-medium text-base-content/60">
						{mediaType === 'music'
							? m.smartlists_automation_profileMusic()
							: m.smartlists_settings_scoringProfile()}
					</span>
				</label>
				<select
					id="scoringProfile"
					bind:value={scoringProfileId}
					class="select-bordered select w-full select-sm"
				>
					<option value="">{m.smartlists_settings_default()}</option>
					{#each availableProfiles as profile (profile.id)}
						<option value={profile.id}>{profile.name}</option>
					{/each}
				</select>
				{#if mediaType === 'music'}
					<p class="mt-1 text-xs text-base-content/60">
						{m.smartlists_automation_profileMusicHint()}
					</p>
				{/if}
			</div>

			<div class="form-control">
				<label class="label cursor-pointer justify-start gap-3 py-1">
					<input
						type="checkbox"
						bind:checked={autoAddMonitored}
						class="checkbox checkbox-sm checkbox-primary"
					/>
					<span class="label-text text-xs font-medium text-base-content/60">
						{m.smartlists_settings_monitorAdded()}
					</span>
				</label>
				<p class="mt-1 text-xs text-base-content/60">{m.smartlists_automation_monitorHint()}</p>
			</div>
		</div>
	{/if}
</div>
