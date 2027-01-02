<script lang="ts">
	import { untrack } from 'svelte';
	import { FolderOpen, Loader2 } from '@lucide/svelte';
	import * as m from '#lib/paraglide/messages.js';
	import { FormCheckbox, FormInput } from '#lib/components/ui/form/index.js';
	import { SettingsSection } from '#lib/components/ui/settings/index.js';
	import FolderBrowser from '#lib/components/library/FolderBrowser.svelte';
	import {
		ARR_APP_NAMES,
		type ArrDelayIssue,
		type ArrFormatIssue,
		type ArrImportPreview,
		type ArrImportRequest,
		type ArrNamingKey,
		type ArrNamingPlan
	} from '#lib/shared/arr-import.js';

	interface Props {
		preview: ArrImportPreview;
		starting: boolean;
		onImport: (picked: Omit<ArrImportRequest, 'url' | 'apiKey'>) => void;
	}

	let { preview, starting, onImport }: Props = $props();

	const ISSUES: Record<ArrFormatIssue, () => string> = {
		original_language: m.arrImport_issueOriginalLanguage,
		language: m.arrImport_issueLanguage,
		pattern: m.arrImport_issuePattern,
		combination: m.arrImport_issueCombination,
		quality: m.arrImport_issueQuality,
		condition: m.arrImport_issueCondition
	};

	const DELAY_ISSUES: Record<ArrDelayIssue, () => string> = {
		preferred: m.arrImport_delayPreferred,
		protocol_off: m.arrImport_delayProtocolOff,
		highest_quality: m.arrImport_delayHighest,
		score: m.arrImport_delayScore
	};
	const NAMING: Record<ArrNamingKey, () => string> = {
		movieFolderFormat: m.settings_naming_movieFolderFormat,
		movieFileFormat: m.settings_naming_movieFileFormat,
		seriesFolderFormat: m.settings_naming_seriesFolderFormat,
		seasonFolderFormat: m.settings_naming_seasonFolderFormat,
		episodeFileFormat: m.settings_naming_episodeFileFormat,
		dailyEpisodeFormat: m.settings_naming_dailyEpisodeFormat,
		animeEpisodeFormat: m.settings_naming_animeEpisodeFormat,
		colonReplacement: m.settings_naming_colonReplacement,
		multiEpisodeStyle: m.settings_naming_multiEpisodeStyle,
		specialsFolder: m.settings_naming_useSpecialsFolder
	};

	const app = $derived(ARR_APP_NAMES[preview.app]);

	// The form starts over with every preview: the page renders a new one for each.
	const initial = untrack(() => preview);
	const folders = $state(
		initial.folders
			.filter(({ exists }) => !exists)
			.map(({ path }) => ({ path, target: path, picked: true }))
	);
	// Not picked by itself: the app may still be downloading with it.
	const clients = $state(
		initial.clients
			.filter(({ status }) => status === 'new')
			.map(({ id }) => ({ id, secret: '', picked: false }))
	);
	const profiles = $state(
		initial.profiles
			.filter(({ exists }) => !exists)
			.map(({ id, titles }) => ({ id, picked: titles > 0 }))
	);
	// Not picked by themselves either: they change what Cinephage does already.
	const naming = $state(
		initial.naming
			.filter(({ status }) => status === 'new')
			.map(({ key }) => ({ key, picked: false }))
	);
	const delays = $state(
		initial.delays.filter(({ exists }) => !exists).map(({ id }) => ({ id, picked: false }))
	);
	let blocklist = $state(false);
	let titles = $state(initial.titles.total > initial.titles.existing);
	let browsing = $state<string | null>(null);

	const picked = $derived({
		folders: folders.filter(({ picked }) => picked).map(({ path, target }) => ({ path, target })),
		clients: clients
			.filter(({ picked }) => picked)
			.map(({ id, secret }) => ({ id, ...(secret ? { secret } : {}) })),
		profiles: profiles.filter(({ picked }) => picked).map(({ id }) => id),
		naming: naming.filter(({ picked }) => picked).map(({ key }) => key),
		delays: delays.filter(({ picked }) => picked).map(({ id }) => id),
		blocklist,
		titles
	});
	const nothing = $derived(
		!picked.titles &&
			!picked.blocklist &&
			[picked.folders, picked.clients, picked.profiles, picked.naming, picked.delays].every(
				(list) => list.length === 0
			)
	);
	const incomplete = $derived(picked.folders.some(({ target }) => !target.trim()));
</script>

<SettingsSection title={m.arrImport_folders()} description={m.arrImport_foldersHelp({ app })}>
	<ul class="divide-y divide-base-content/10">
		{#each preview.folders as folder (folder.path)}
			{const choice = $derived(folders.find(({ path }) => path === folder.path))}
			<li class="py-2">
				{#if choice}
					<FormCheckbox
						bind:checked={choice.picked}
						label={folder.path}
						description={m.arrImport_titlesIn({ count: folder.titles })}
					/>
					{#if choice.picked}
						<div class="flex items-end gap-2 pl-8">
							<div class="min-w-0 flex-1">
								<FormInput
									id={`arr-folder-${folder.path}`}
									label={m.arrImport_folderHere()}
									bind:value={choice.target}
								/>
							</div>
							<button
								type="button"
								class="btn btn-ghost btn-sm"
								aria-label={m.common_browseFolders()}
								onclick={() => (browsing = browsing === folder.path ? null : folder.path)}
							>
								<FolderOpen class="h-4 w-4" />
							</button>
						</div>
						{#if browsing === folder.path}
							<div class="mt-2 pl-8">
								<FolderBrowser
									value={choice.target}
									onSelect={(path) => {
										choice.target = path;
										browsing = null;
									}}
									onCancel={() => (browsing = null)}
								/>
							</div>
						{/if}
					{/if}
				{:else}
					{@render done(folder.path, m.arrImport_alreadyHere())}
				{/if}
			</li>
		{:else}
			<li class="text-sm text-base-content/60">{m.common_none()}</li>
		{/each}
	</ul>
</SettingsSection>

<SettingsSection title={m.arrImport_profiles()} description={m.arrImport_profilesHelp()}>
	<ul class="divide-y divide-base-content/10">
		{#each preview.profiles as profile (profile.id)}
			{const choice = $derived(profiles.find(({ id }) => id === profile.id))}
			<li class="py-1">
				{#if choice}
					<FormCheckbox
						bind:checked={choice.picked}
						label={profile.name}
						description={m.arrImport_profileFacts({
							titles: profile.titles,
							formats: profile.formats
						})}
					/>
					{#if profile.skippedFormats.length > 0}
						<details class="mb-2 pl-8 text-xs text-base-content/60">
							<summary class="cursor-pointer">
								{m.arrImport_skippedFormats({ count: profile.skippedFormats.length })}
							</summary>
							<ul class="mt-1 list-disc pl-4">
								{#each profile.skippedFormats as format, index (index)}
									<li>{format.name}: {ISSUES[format.issue]()}</li>
								{/each}
							</ul>
						</details>
					{/if}
				{:else}
					{@render done(profile.name, m.arrImport_profileHere())}
				{/if}
			</li>
		{:else}
			<li class="text-sm text-base-content/60">{m.common_none()}</li>
		{/each}
	</ul>
</SettingsSection>

<SettingsSection title={m.arrImport_clients()} description={m.arrImport_clientsHelp({ app })}>
	<ul class="divide-y divide-base-content/10">
		{#each preview.clients as client (client.id)}
			{const choice = $derived(clients.find(({ id }) => id === client.id))}
			<li class="py-1">
				{#if choice}
					<FormCheckbox
						bind:checked={choice.picked}
						label={client.name}
						description={client.address}
					/>
					{#if choice.picked && client.needsSecret}
						<div class="max-w-sm pb-2 pl-8">
							<FormInput
								id={`arr-client-${client.id}`}
								type="password"
								label={m.arrImport_clientSecret()}
								bind:value={choice.secret}
							/>
						</div>
					{/if}
				{:else}
					{@render done(
						client.name,
						client.status === 'exists'
							? m.arrImport_alreadyHere()
							: m.arrImport_clientUnsupported({ kind: client.implementation })
					)}
				{/if}
			</li>
		{:else}
			<li class="text-sm text-base-content/60">{m.common_none()}</li>
		{/each}
	</ul>
</SettingsSection>

<SettingsSection title={m.nav_naming()} description={m.arrImport_namingHelp()}>
	{#if !preview.renames}
		<p class="text-sm text-base-content/60">{m.arrImport_namingOff({ app })}</p>
	{/if}
	<ul class="divide-y divide-base-content/10">
		{#each preview.naming as plan (plan.key)}
			{const choice = $derived(naming.find(({ key }) => key === plan.key))}
			<li class="py-1">
				{#if choice}
					<FormCheckbox
						bind:checked={choice.picked}
						label={NAMING[plan.key]()}
						description={m.arrImport_namingExample({ name: plan.example ?? '' })}
					/>
				{:else}
					{@render done(
						NAMING[plan.key](),
						plan.status === 'exists'
							? m.arrImport_namingSame()
							: m.arrImport_namingNone({ source: plan.source })
					)}
				{/if}
				{@render differences(plan)}
			</li>
		{:else}
			<li class="text-sm text-base-content/60">{m.common_none()}</li>
		{/each}
	</ul>
</SettingsSection>

<SettingsSection
	title={m.settings_quality_delay_tab()}
	description={m.arrImport_delaysHelp({ app })}
>
	<ul class="divide-y divide-base-content/10">
		{#each preview.delays as delay (delay.id)}
			{const choice = $derived(delays.find(({ id }) => id === delay.id))}
			<li class="py-1">
				{#if choice}
					<FormCheckbox
						bind:checked={choice.picked}
						label={delay.name}
						description={m.arrImport_delayFacts({
							titles: delay.titles,
							torrent: delay.torrentDelay,
							usenet: delay.usenetDelay
						})}
					/>
					{#if delay.issues.length > 0}
						<ul class="mb-2 list-disc pl-12 text-xs text-base-content/60">
							{#each delay.issues as issue (issue)}
								<li>{DELAY_ISSUES[issue]()}</li>
							{/each}
						</ul>
					{/if}
				{:else}
					{@render done(delay.name, m.arrImport_alreadyHere())}
				{/if}
			</li>
		{:else}
			<li class="text-sm text-base-content/60">{m.common_none()}</li>
		{/each}
	</ul>
</SettingsSection>

<SettingsSection title={m.nav_blocklist()}>
	<FormCheckbox
		bind:checked={blocklist}
		disabled={preview.blocklist.total === 0}
		label={m.arrImport_blocklistPick({ count: preview.blocklist.total })}
		description={m.arrImport_blocklistHelp({ known: preview.blocklist.known })}
	/>
</SettingsSection>

<SettingsSection
	variant="flat"
	title={preview.app === 'radarr' ? m.common_movies() : m.common_tvShows()}
>
	<FormCheckbox
		bind:checked={titles}
		disabled={preview.titles.total === 0}
		label={m.arrImport_titles({
			count: preview.titles.total - preview.titles.existing,
			existing: preview.titles.existing
		})}
		description={m.arrImport_titlesHelp()}
	/>
	<div>
		<button
			type="button"
			class="btn btn-primary btn-sm"
			disabled={nothing || incomplete || starting}
			onclick={() => onImport($state.snapshot(picked))}
		>
			{#if starting}<Loader2 class="h-4 w-4 animate-spin" />{/if}
			{m.action_import()}
		</button>
	</div>
</SettingsSection>

{#snippet differences({ key, source, target, dropped, changed }: ArrNamingPlan)}
	<div class="space-y-1 pb-2 pl-8 text-xs text-base-content/60">
		{#if target && key.endsWith('Format')}
			<p class="break-all"><code>{source}</code> → <code>{target}</code></p>
		{/if}
		{#if dropped.length > 0}
			<p>{m.arrImport_namingDropped({ tokens: dropped.join(', ') })}</p>
		{/if}
		{#if changed.length > 0}
			<p>{m.arrImport_namingChanged({ tokens: changed.join(', ') })}</p>
		{/if}
	</div>
{/snippet}

{#snippet done(name: string, note: string)}
	<div class="py-2">
		<span class="text-sm">{name}</span>
		<p class="text-xs text-base-content/60">{note}</p>
	</div>
{/snippet}
