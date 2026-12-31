<script lang="ts">
	import { CheckCircle2 } from '@lucide/svelte';
	import { createDownloadClient, testNewDownloadClient } from '#lib/api/settings.js';
	import { connectInstalledDownloadClient } from '#lib/api/setup.js';
	import { FormInput } from '#lib/components/ui/form/index.js';
	import * as m from '#lib/paraglide/messages.js';
	import type { SetupOverview } from '#lib/setup/types.js';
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

	type ClientId = 'qbittorrent' | 'transmission' | 'deluge' | 'sabnzbd' | 'nzbget';

	const CLIENTS: Array<{
		id: ClientId;
		name: string;
		port: number;
		description: () => string;
		login: 'account' | 'password' | 'key';
		recommended?: boolean;
	}> = [
		{
			id: 'qbittorrent',
			name: 'qBittorrent',
			port: 8080,
			description: m.setupAssistant_client_qbittorrent,
			login: 'account',
			recommended: true
		},
		{
			id: 'transmission',
			name: 'Transmission',
			port: 9091,
			description: m.setupAssistant_client_transmission,
			login: 'account'
		},
		{
			id: 'deluge',
			name: 'Deluge',
			port: 8112,
			description: m.setupAssistant_client_deluge,
			login: 'password'
		},
		{
			id: 'sabnzbd',
			name: 'SABnzbd',
			port: 8080,
			description: m.setupAssistant_client_sabnzbd,
			login: 'key'
		},
		{
			id: 'nzbget',
			name: 'NZBGet',
			port: 6789,
			description: m.setupAssistant_client_nzbget,
			login: 'account'
		}
	];

	const installed = $derived(overview.downloadClient);
	const usesUsenet = $derived(installed?.id === 'sabnzbd' || installed?.id === 'nzbget');
	const complete = $derived(overview.connectedDownloadClients.length > 0);

	let selected = $state<ClientId | null>(null);
	let host = $state('');
	let port = $state<number>(8080);
	let username = $state('');
	let password = $state('');
	let busy = $state(false);
	let error = $state('');

	const client = $derived(CLIENTS.find((entry) => entry.id === selected));

	function select(id: string) {
		selected = id as ClientId;
		port = CLIENTS.find((entry) => entry.id === id)?.port ?? port;
		error = '';
	}

	async function run(action: () => Promise<{ success: boolean; error?: string }>) {
		busy = true;
		error = '';
		try {
			const result = await action();
			if (!result.success) {
				error = result.error ?? m.setupAssistant_connectFailed();
				return;
			}
			await onChanged();
		} catch (cause) {
			error = cause instanceof Error ? cause.message : m.setupAssistant_connectFailed();
		} finally {
			busy = false;
		}
	}

	async function connectManually() {
		if (!client) return { success: false, error: m.setupAssistant_downloads_choose() };
		const connection = {
			implementation: client.id,
			host: host.trim(),
			port,
			useSsl: false,
			username: client.login === 'account' ? username.trim() : undefined,
			password: password.trim() || undefined
		};
		const test = await testNewDownloadClient(
			connection as Parameters<typeof testNewDownloadClient>[0]
		);
		if (!test.success) return test;
		return createDownloadClient({
			...connection,
			name: client.name,
			enabled: true,
			musicCategory: 'music',
			removeAfterImport: true
		} as Parameters<typeof createDownloadClient>[0]);
	}
</script>

<SetupStepHeader
	title={m.setupAssistant_downloads_title()}
	intro={m.setupAssistant_downloads_intro()}
/>

{#if installed}
	<SetupInstalledProgram
		program={installed}
		text={m.setupAssistant_installed()}
		connectedText={usesUsenet
			? m.setupAssistant_downloads_usenetHint({ name: installed.name })
			: undefined}
		action={m.setupAssistant_connect({ name: installed.name })}
		{busy}
		onConnect={() => run(connectInstalledDownloadClient)}
	/>
{:else if complete}
	{#each overview.connectedDownloadClients as name (name)}
		<p class="flex items-center gap-2">
			<CheckCircle2 class="h-5 w-5 text-success" />
			{m.setupAssistant_connected({ name })}
		</p>
	{/each}
{:else}
	<SetupChoiceCards
		legend={m.setupAssistant_downloads_choose()}
		choices={CLIENTS.map(({ id, name, description, recommended }) => ({
			id,
			name,
			description: description(),
			recommended
		}))}
		{selected}
		onSelect={select}
	/>
	{#if client}
		<form
			id="setup-download-client"
			class="grid gap-3 sm:grid-cols-2"
			onsubmit={(event) => {
				event.preventDefault();
				void run(connectManually);
			}}
		>
			<FormInput
				id="setup-client-host"
				label={m.setupAssistant_field_host()}
				helpText={m.setupAssistant_field_hostHelp()}
				placeholder="192.168.1.10"
				bind:value={host}
				required
			/>
			<FormInput
				id="setup-client-port"
				type="number"
				label={m.setupAssistant_field_port()}
				bind:value={port}
				min={1}
				max={65535}
				required
			/>
			{#if client.login === 'account'}
				<FormInput
					id="setup-client-username"
					label={m.setupAssistant_field_username()}
					bind:value={username}
				/>
			{/if}
			<FormInput
				id="setup-client-password"
				type="password"
				label={client.login === 'key'
					? m.setupAssistant_field_apiKey()
					: m.setupAssistant_field_password()}
				helpText={client.login === 'key' ? m.setupAssistant_field_apiKeyHelpSabnzbd() : undefined}
				bind:value={password}
			/>
		</form>
	{/if}
	<p class="text-sm text-base-content/70">{m.setupAssistant_downloads_other()}</p>
{/if}

{#if error}
	<div class="alert text-sm alert-error" role="alert">{error}</div>
{/if}

<SetupStepActions
	{complete}
	{busy}
	action={!installed && client ? m.setupAssistant_connect({ name: client.name }) : undefined}
	onAction={() => run(connectManually)}
	{onBack}
	{onNext}
/>
