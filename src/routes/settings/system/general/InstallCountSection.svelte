<script lang="ts">
	import { untrack } from 'svelte';
	import { updateInstallCount } from '#lib/api/settings.js';
	import { SettingsSection } from '#lib/components/ui/settings/index.js';
	import * as m from '#lib/paraglide/messages.js';
	import type {
		InstallCountStatus,
		InstallKind,
		TelemetryDistro,
		TelemetryGpuVendor,
		TelemetryPlatform
	} from '#lib/shared/install-count.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import { formatDisplayDate } from '#lib/utils/format.js';

	let { status }: { status: InstallCountStatus } = $props();

	let enabled = $state(untrack(() => status.enabled === true));
	let payload = $state(untrack(() => status.payload));
	let saving = $state(false);

	const INSTALL_LABELS: Record<InstallKind, string> = {
		docker: 'Docker',
		unraid: 'Unraid',
		proxmox: 'Proxmox',
		podman: 'Podman',
		kubernetes: 'Kubernetes',
		native: 'Native',
		other: 'Other'
	};
	const PLATFORM_LABELS: Record<TelemetryPlatform, string> = {
		linux: 'Linux',
		windows: 'Windows',
		macos: 'macOS',
		other: 'Other'
	};
	const DISTRO_LABELS: Record<TelemetryDistro, string> = {
		debian: 'Debian',
		ubuntu: 'Ubuntu',
		unraid: 'Unraid',
		alpine: 'Alpine',
		truenas: 'TrueNAS',
		synology: 'Synology DSM',
		fedora: 'Fedora',
		rhel: 'RHEL',
		arch: 'Arch Linux',
		windows: 'Windows',
		macos: 'macOS',
		other: 'Other'
	};
	const GPU_LABELS: Record<TelemetryGpuVendor, string> = {
		intel: 'Intel',
		amd: 'AMD',
		nvidia: 'NVIDIA',
		other: 'GPU'
	};
	const TRANSCODE_LABELS = {
		auto: 'Auto',
		nvenc: 'NVENC',
		vaapi: 'VA-API',
		off: 'Off'
	} as const;
	const BITRATE_LABELS = {
		auto: 'Auto',
		on: 'On',
		off: 'Off'
	} as const;
	const ENCODER_LABELS = {
		nvenc: 'NVENC',
		vaapi: 'VA-API'
	} as const;

	const rows = $derived.by(() => {
		const value = payload;
		const onOff = (on: boolean) => (on ? m.installCount_on() : m.installCount_off());
		const none = m.installCount_none();
		const list = (items: string[]) => (items.length ? items.join(', ') : none);
		const servers = [
			value.features.media_servers.jellyfin ? 'Jellyfin' : null,
			value.features.media_servers.plex ? 'Plex' : null,
			value.features.media_servers.emby ? 'Emby' : null
		].filter((name): name is string => name !== null);
		const os = [DISTRO_LABELS[value.system.distro], value.system.os_version]
			.filter(Boolean)
			.join(' ');
		const gpu = value.system.gpu.map((card) => {
			const name = card.model ?? GPU_LABELS[card.vendor];
			const bits: string[] = [ENCODER_LABELS[card.encoder]];
			if (!card.works) bits.push('failed');
			if (card.tonemap) bits.push('tonemap');
			return `${name} (${bits.join(', ')})`;
		});
		return [
			{ label: m.installCount_fieldVersion(), value: value.version },
			{ label: m.installCount_fieldInstall(), value: INSTALL_LABELS[value.install] },
			{
				label: m.installCount_fieldPlatform(),
				value: `${PLATFORM_LABELS[value.platform]} · ${value.arch}`
			},
			{ label: m.installCount_fieldAge(), value: value.age },
			{ label: m.installCount_fieldOs(), value: os },
			{ label: m.installCount_fieldKernel(), value: value.system.kernel ?? none },
			{ label: m.installCount_fieldCpu(), value: value.system.cpu_model ?? none },
			{
				label: m.installCount_fieldCores(),
				value: value.system.cores !== null ? String(value.system.cores) : none
			},
			{
				label: m.installCount_fieldMemory(),
				value: value.system.memory_gb !== null ? `${value.system.memory_gb} GB` : none
			},
			{ label: m.installCount_fieldGpu(), value: gpu.length ? gpu.join('\n') : none },
			{ label: m.installCount_fieldNode(), value: value.runtime.node ?? none },
			{ label: m.installCount_fieldFfmpeg(), value: value.runtime.ffmpeg ?? none },
			{
				label: m.installCount_fieldDbSchema(),
				value:
					value.runtime.database_schema_version !== null
						? String(value.runtime.database_schema_version)
						: none
			},
			{
				label: m.installCount_fieldTranscode(),
				value: TRANSCODE_LABELS[value.playback.transcode_acceleration]
			},
			{
				label: m.installCount_fieldHardwareDecode(),
				value: onOff(value.playback.hardware_decode)
			},
			{
				label: m.installCount_fieldHardwareTonemap(),
				value: onOff(value.playback.hardware_tonemap)
			},
			{
				label: m.installCount_fieldAdaptiveBitrate(),
				value: BITRATE_LABELS[value.playback.adaptive_bitrate]
			},
			{ label: m.installCount_fieldId(), value: onOff(Boolean(value.install_id)) },
			{
				label: m.installCount_fieldNetwork(),
				value: onOff(value.features.cinephage_network)
			},
			{ label: m.installCount_fieldIndexers(), value: onOff(value.features.indexers) },
			{
				label: m.installCount_fieldDownloadClients(),
				value: list(value.features.download_clients)
			},
			{
				label: m.installCount_fieldMediaServers(),
				value: servers.length ? servers.join(', ') : none
			},
			{
				label: m.installCount_fieldSubtitleProviders(),
				value: list(value.features.subtitles)
			},
			{
				label: m.installCount_fieldNotifications(),
				value: list(value.features.notifications)
			},
			{ label: m.installCount_fieldLiveTv(), value: list(value.features.live_tv) },
			{ label: m.installCount_fieldMusic(), value: onOff(value.features.music) }
		];
	});

	async function toggle() {
		const next = !enabled;
		enabled = next;
		saving = true;
		try {
			const updated = await updateInstallCount(next);
			enabled = updated.enabled === true;
			payload = updated.payload;
			toasts.success(updated.enabled ? m.installCount_enabled() : m.installCount_disabled());
		} catch (cause) {
			enabled = !next;
			toasts.error(m.installCount_saveFailed(), {
				description: cause instanceof Error ? cause.message : undefined
			});
		} finally {
			saving = false;
		}
	}
</script>

<SettingsSection title={m.installCount_title()} description={m.installCount_description()}>
	{#snippet actions()}
		<input
			type="checkbox"
			class="toggle toggle-primary"
			bind:checked={() => enabled, toggle}
			disabled={saving}
			aria-label={m.installCount_title()}
		/>
	{/snippet}

	<div class="space-y-4 rounded-lg bg-base-100 p-4">
		<div class="space-y-2">
			<p class="text-sm font-medium">{m.installCount_previewTitle()}</p>
			<p class="text-sm text-base-content/70">{m.installCount_previewNote()}</p>
			<dl class="grid gap-x-8 text-sm sm:grid-cols-2">
				{#each rows as row (row.label)}
					<div class="flex items-start justify-between gap-4 border-b border-base-content/5 py-1.5">
						<dt class="shrink-0 text-base-content/70">{row.label}</dt>
						<dd class="min-w-0 text-right font-mono text-xs break-words whitespace-pre-line">
							{row.value}
						</dd>
					</div>
				{/each}
			</dl>
			<details class="text-sm">
				<summary class="cursor-pointer text-base-content/70">
					{m.installCount_payloadLabel()}
				</summary>
				<pre
					class="mt-2 overflow-x-auto rounded-lg bg-base-300 p-3 text-xs break-words whitespace-pre-wrap">{JSON.stringify(
						payload,
						null,
						2
					)}</pre>
			</details>
		</div>

		<p class="text-sm text-base-content/70">
			{status.lastSentAt
				? m.installCount_lastSent({ date: formatDisplayDate(status.lastSentAt) })
				: m.installCount_neverSent()}
		</p>
	</div>
</SettingsSection>
