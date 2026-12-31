<script lang="ts">
	import { CheckCircle2 } from '@lucide/svelte';
	import { createMediaBrowserNotification } from '#lib/api/settings.js';
	import { connectInstalledMediaServer } from '#lib/api/setup.js';
	import { FormInput } from '#lib/components/ui/form/index.js';
	import * as m from '#lib/paraglide/messages.js';
	import type { SetupMediaServerError, SetupOverview } from '#lib/setup/types.js';
	import SetupChoiceCards from './SetupChoiceCards.svelte';
	import SetupInstalledProgram from './SetupInstalledProgram.svelte';
	import SetupStepActions from './SetupStepActions.svelte';
	import SetupStepHeader from './SetupStepHeader.svelte';

	interface Props {
		overview: SetupOverview;
		onChanged: () => Promise<void>;
		onBack: () => void;
		onNext: () => void;
	}

	let { overview, onChanged, onBack, onNext }: Props = $props();

	type ServerId = 'jellyfin' | 'plex' | 'emby';

	const SERVERS: Array<{
		id: ServerId;
		name: string;
		port: number;
		description: () => string;
		recommended?: boolean;
	}> = [
		{
			id: 'jellyfin',
			name: 'Jellyfin',
			port: 8096,
			description: m.setupAssistant_server_jellyfin,
			recommended: true
		},
		{ id: 'plex', name: 'Plex', port: 32400, description: m.setupAssistant_server_plex },
		{ id: 'emby', name: 'Emby', port: 8096, description: m.setupAssistant_server_emby }
	];
	const PLEX_TOKEN_HELP =
		'https://support.plex.tv/articles/204059436-finding-an-authentication-token-x-plex-token/';

	const ERROR_TEXTS: Record<SetupMediaServerError, (inputs: { name: string }) => string> = {
		'not-ready': m.setupAssistant_media_error_notReady,
		'already-configured': m.setupAssistant_media_error_alreadyConfigured,
		failed: m.setupAssistant_media_error_failed
	};

	const installed = $derived(overview.mediaServer);
	const complete = $derived(overview.connectedMediaServers.length > 0);

	let picked = $state<ServerId | null>(null);
	let url = $state('');
	let apiKey = $state('');
	let busy = $state(false);
	let error = $state('');
	/** Shown when the installed server cannot be set up without its owner. */
	let byHand = $state(false);

	// The installed server is the one to connect; its address is known.
	const selected = $derived(installed ? (installed.id as ServerId) : picked);
	const server = $derived(SERVERS.find((entry) => entry.id === selected));
	const showForm = $derived(
		!complete && server !== undefined && (!installed || !installed.automatic || byHand)
	);
	const effectiveUrl = $derived(
		installed ? `http://${installed.id}:${server?.port}` : url.trim().replace(/\/+$/, '')
	);

	async function setUpInstalled() {
		if (!installed) return;
		busy = true;
		error = '';
		try {
			const result = await connectInstalledMediaServer();
			if (result.success) {
				await onChanged();
				return;
			}
			const reason = result.error ?? 'failed';
			error = ERROR_TEXTS[reason]({ name: installed.name });
			byHand = reason !== 'not-ready';
		} catch (cause) {
			error = cause instanceof Error ? cause.message : m.setupAssistant_connectFailed();
		} finally {
			busy = false;
		}
	}

	async function connectManually() {
		if (!server) return;
		busy = true;
		error = '';
		try {
			await createMediaBrowserNotification({
				name: server.name,
				serverType: server.id,
				host: effectiveUrl,
				apiKey: apiKey.trim()
			} as Parameters<typeof createMediaBrowserNotification>[0]);
			await onChanged();
		} catch (cause) {
			error = cause instanceof Error ? cause.message : m.setupAssistant_connectFailed();
		} finally {
			busy = false;
		}
	}
</script>

<SetupStepHeader title={m.setupAssistant_media_title()} intro={m.setupAssistant_media_intro()} />

{#if installed}
	<SetupInstalledProgram
		program={installed}
		text={installed.automatic
			? m.setupAssistant_media_automatic()
			: m.setupAssistant_media_manual({ name: installed.name })}
		connectedText={installed.automatic
			? m.setupAssistant_media_login({ name: installed.name })
			: undefined}
		action={installed.automatic
			? m.setupAssistant_media_automaticButton({ name: installed.name })
			: undefined}
		{busy}
		onConnect={setUpInstalled}
	/>
{:else if complete}
	{#each overview.connectedMediaServers as name (name)}
		<p class="flex items-center gap-2">
			<CheckCircle2 class="h-5 w-5 text-success" />
			{m.setupAssistant_connected({ name })}
		</p>
	{/each}
{:else}
	<SetupChoiceCards
		legend={m.setupAssistant_media_choose()}
		choices={SERVERS.map(({ id, name, description, recommended }) => ({
			id,
			name,
			description: description(),
			recommended
		}))}
		{selected}
		onSelect={(id) => {
			picked = id as ServerId;
			error = '';
		}}
	/>
{/if}

{#if error}
	<div class="alert text-sm alert-error" role="alert">{error}</div>
{/if}

{#if showForm && server}
	<form
		class="space-y-3"
		onsubmit={(event) => {
			event.preventDefault();
			void connectManually();
		}}
	>
		{#if !installed}
			<FormInput
				id="setup-server-url"
				type="url"
				label={m.setupAssistant_field_host()}
				helpText={m.setupAssistant_field_hostHelp()}
				placeholder={`http://192.168.1.10:${server.port}`}
				bind:value={url}
				required
			/>
		{/if}
		<FormInput
			id="setup-server-key"
			type="password"
			label={server.id === 'plex' ? 'X-Plex-Token' : m.setupAssistant_field_apiKey()}
			helpText={server.id === 'plex'
				? undefined
				: m.setupAssistant_media_keyHelp({ name: server.name })}
			bind:value={apiKey}
			required
		/>
		{#if server.id === 'plex'}
			<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- external page -->
			<a href={PLEX_TOKEN_HELP} target="_blank" rel="noopener noreferrer" class="link text-sm">
				{m.setupAssistant_media_plexTokenHelp()}
			</a>
		{/if}
	</form>
{/if}

<SetupStepActions
	{complete}
	{busy}
	action={showForm && server ? m.setupAssistant_connect({ name: server.name }) : undefined}
	onAction={connectManually}
	{onBack}
	{onNext}
/>
