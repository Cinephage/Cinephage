<script lang="ts">
	import { untrack } from 'svelte';
	import { updateInstallCount, updateInstallCountOmitted } from '#lib/api/settings.js';
	import { SettingsSection } from '#lib/components/ui/settings/index.js';
	import * as m from '#lib/paraglide/messages.js';
	import {
		orderOmittedTelemetryFields,
		type InstallCountStatus,
		type InstallKind,
		type TelemetryDistro,
		type TelemetryGpuVendor,
		type TelemetryOmittableField,
		type TelemetryPlatform
	} from '#lib/shared/install-count.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import { formatDisplayDate } from '#lib/utils/format.js';

	let { status }: { status: InstallCountStatus } = $props();

	let enabled = $state(untrack(() => status.enabled === true));
	let payload = $state(untrack(() => status.payload));
	let omitted = $state<TelemetryOmittableField[]>(untrack(() => status.payload.omitted ?? []));
	let saving = $state(false);

	const omittedSet = $derived(new Set(omitted));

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

	interface PreviewRow {
		label: string;
		key?: TelemetryOmittableField;
		value?: string;
		muted?: boolean;
		omitted?: boolean;
		chips?: string[];
	}

	const groups = $derived.by(() => {
		const value = payload;
		const system = value.system ?? {};
		const runtime = value.runtime ?? {};
		const playback = value.playback ?? {};
		const features = value.features ?? {};
		const onOff = (on: boolean) => (on ? m.installCount_on() : m.installCount_off());
		const none = m.installCount_none();
		const omittedText = m.installCount_omitted();

		const fixedRow = (label: string, text: string): PreviewRow => ({ label, value: text });
		const textRow = (label: string, text: string | null | undefined): PreviewRow => ({
			label,
			value: text || none,
			muted: !text
		});
		const optionalTextRow = (
			key: TelemetryOmittableField,
			label: string,
			text: string | null | undefined,
			suffix = ''
		): PreviewRow => {
			if (omittedSet.has(key)) {
				return { label, key, value: omittedText, muted: true, omitted: true };
			}
			return {
				label,
				key,
				value: text ? `${text}${suffix}` : none,
				muted: !text
			};
		};
		const optionalStateRow = (
			key: TelemetryOmittableField,
			label: string,
			on: boolean
		): PreviewRow => {
			if (omittedSet.has(key)) {
				return { label, key, value: omittedText, muted: true, omitted: true };
			}
			return { label, key, value: onOff(on), muted: !on };
		};
		const optionalChipRow = (
			key: TelemetryOmittableField,
			label: string,
			items: string[]
		): PreviewRow => {
			if (omittedSet.has(key)) {
				return { label, key, value: omittedText, muted: true, omitted: true };
			}
			return { label, key, chips: items };
		};

		const servers = [
			features.media_servers?.jellyfin ? 'Jellyfin' : null,
			features.media_servers?.plex ? 'Plex' : null,
			features.media_servers?.emby ? 'Emby' : null
		].filter((name): name is string => name !== null);
		const os = [system.distro ? DISTRO_LABELS[system.distro] : null, system.os_version]
			.filter(Boolean)
			.join(' ');
		const gpu = (system.gpu ?? []).map((card) => {
			const name = card.model ?? GPU_LABELS[card.vendor];
			const bits: string[] = [ENCODER_LABELS[card.encoder]];
			if (!card.works) bits.push('failed');
			if (card.tonemap) bits.push('tonemap');
			return `${name} (${bits.join(', ')})`;
		});
		const transcode = playback.transcode_acceleration
			? TRANSCODE_LABELS[playback.transcode_acceleration]
			: null;
		const bitrate = playback.adaptive_bitrate ? BITRATE_LABELS[playback.adaptive_bitrate] : null;

		const installRows: PreviewRow[] = [
			fixedRow(m.installCount_fieldVersion(), value.version),
			fixedRow(m.installCount_fieldInstall(), INSTALL_LABELS[value.install]),
			fixedRow(
				m.installCount_fieldPlatform(),
				`${PLATFORM_LABELS[value.platform]} · ${value.arch}`
			),
			fixedRow(m.installCount_fieldAge(), value.age),
			{
				label: m.installCount_fieldId(),
				value: onOff(Boolean(value.install_id)),
				muted: !value.install_id
			}
		];
		const systemRows: PreviewRow[] = [
			optionalTextRow('system.os', m.installCount_fieldOs(), os || null),
			optionalTextRow('system.kernel', m.installCount_fieldKernel(), system.kernel),
			optionalTextRow('system.cpu_model', m.installCount_fieldCpu(), system.cpu_model),
			optionalTextRow(
				'system.cores',
				m.installCount_fieldCores(),
				system.cores !== null && system.cores !== undefined ? String(system.cores) : null
			),
			optionalTextRow(
				'system.memory_gb',
				m.installCount_fieldMemory(),
				system.memory_gb !== null && system.memory_gb !== undefined
					? String(system.memory_gb)
					: null,
				' GB'
			),
			optionalTextRow('system.gpu', m.installCount_fieldGpu(), gpu.length ? gpu.join('\n') : null)
		];
		const runtimeRows: PreviewRow[] = [
			optionalTextRow('runtime.node', m.installCount_fieldNode(), runtime.node),
			optionalTextRow('runtime.ffmpeg', m.installCount_fieldFfmpeg(), runtime.ffmpeg),
			optionalTextRow(
				'runtime.database_schema_version',
				m.installCount_fieldDbSchema(),
				runtime.database_schema_version !== null && runtime.database_schema_version !== undefined
					? String(runtime.database_schema_version)
					: null
			)
		];
		const playbackRows: PreviewRow[] = [
			optionalTextRow(
				'playback.transcode_acceleration',
				m.installCount_fieldTranscode(),
				transcode
			),
			optionalStateRow(
				'playback.hardware_decode',
				m.installCount_fieldHardwareDecode(),
				Boolean(playback.hardware_decode)
			),
			optionalStateRow(
				'playback.hardware_tonemap',
				m.installCount_fieldHardwareTonemap(),
				Boolean(playback.hardware_tonemap)
			),
			optionalTextRow('playback.adaptive_bitrate', m.installCount_fieldAdaptiveBitrate(), bitrate)
		];
		const featureRows: PreviewRow[] = [
			optionalStateRow(
				'features.cinephage_network',
				m.installCount_fieldNetwork(),
				Boolean(features.cinephage_network)
			),
			optionalStateRow(
				'features.indexers',
				m.installCount_fieldIndexers(),
				Boolean(features.indexers)
			),
			optionalChipRow(
				'features.download_clients',
				m.installCount_fieldDownloadClients(),
				features.download_clients ?? []
			),
			optionalChipRow('features.media_servers', m.installCount_fieldMediaServers(), servers),
			optionalChipRow(
				'features.subtitles',
				m.installCount_fieldSubtitleProviders(),
				features.subtitles ?? []
			),
			optionalChipRow(
				'features.notifications',
				m.installCount_fieldNotifications(),
				features.notifications ?? []
			),
			optionalChipRow('features.live_tv', m.installCount_fieldLiveTv(), features.live_tv ?? []),
			optionalStateRow('features.music', m.installCount_fieldMusic(), Boolean(features.music))
		];

		const buildGroup = (title: string, rows: PreviewRow[]) => {
			const optionalKeys = rows
				.map((row) => row.key)
				.filter((key): key is TelemetryOmittableField => key !== undefined);
			const omittedCount = optionalKeys.filter((key) => omittedSet.has(key)).length;
			return {
				title,
				rows,
				optionalKeys,
				allOmitted: optionalKeys.length > 0 && omittedCount === optionalKeys.length,
				partlyOmitted: omittedCount > 0 && omittedCount < optionalKeys.length
			};
		};

		return [
			buildGroup(m.installCount_groupInstall(), installRows),
			buildGroup(m.installCount_groupSystem(), systemRows),
			buildGroup(m.installCount_groupRuntime(), runtimeRows),
			buildGroup(m.installCount_groupPlayback(), playbackRows),
			buildGroup(m.installCount_groupServices(), featureRows)
		];
	});

	function indeterminate(active: boolean) {
		return (node: HTMLInputElement) => {
			node.indeterminate = active;
		};
	}

	async function saveOmitted(nextRaw: TelemetryOmittableField[]) {
		const next = orderOmittedTelemetryFields(nextRaw);
		const previous = omitted;
		omitted = next;
		saving = true;
		try {
			const updated = await updateInstallCountOmitted(next);
			enabled = updated.enabled === true;
			payload = updated.payload;
			omitted = updated.payload.omitted ?? [];
		} catch (cause) {
			omitted = previous;
			toasts.error(m.installCount_saveFailed(), {
				description: cause instanceof Error ? cause.message : undefined
			});
		} finally {
			saving = false;
		}
	}

	function toggleField(key: TelemetryOmittableField) {
		const next = omittedSet.has(key) ? omitted.filter((item) => item !== key) : [...omitted, key];
		void saveOmitted(next);
	}

	function toggleGroup(keys: TelemetryOmittableField[]) {
		const allOmitted = keys.every((key) => omittedSet.has(key));
		const next = allOmitted ? omitted.filter((key) => !keys.includes(key)) : [...omitted, ...keys];
		void saveOmitted(next);
	}

	async function toggle() {
		const next = !enabled;
		enabled = next;
		saving = true;
		try {
			const updated = await updateInstallCount(next);
			enabled = updated.enabled === true;
			payload = updated.payload;
			omitted = updated.payload.omitted ?? [];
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
		<div class="space-y-5">
			<div class="space-y-1">
				<p class="text-sm font-medium">{m.installCount_previewTitle()}</p>
				<p class="text-sm text-base-content/70">{m.installCount_previewNote()}</p>
				<p class="text-xs text-base-content/60">{m.installCount_previewHint()}</p>
			</div>
			{#each groups as group (group.title)}
				<section class="space-y-1">
					<div class="flex items-center justify-between gap-3">
						<h3 class="text-xs font-semibold tracking-wide text-base-content/50 uppercase">
							{group.title}
						</h3>
						{#if group.optionalKeys.length > 1}
							<label class="flex cursor-pointer items-center gap-1.5 text-xs text-base-content/60">
								<span>{m.installCount_omitAll()}</span>
								<input
									type="checkbox"
									class="checkbox checkbox-xs"
									checked={group.allOmitted}
									{@attach indeterminate(group.partlyOmitted)}
									onchange={() => toggleGroup(group.optionalKeys)}
									disabled={saving}
									aria-label={`${m.installCount_omitAll()} ${group.title}`}
								/>
							</label>
						{/if}
					</div>
					<dl class="grid gap-x-8 text-sm sm:grid-cols-2">
						{#each group.rows as row (row.label)}
							<div
								class="flex items-start justify-between gap-4 border-b border-base-content/5 py-1.5"
							>
								<dt class="min-w-0 shrink-0 text-base-content/70">
									{#if row.key}
										<label class="flex cursor-pointer items-center gap-2">
											<input
												type="checkbox"
												class="checkbox checkbox-xs"
												checked={!omittedSet.has(row.key)}
												onchange={() => row.key && toggleField(row.key)}
												disabled={saving}
												aria-label={row.label}
											/>
											<span>{row.label}</span>
										</label>
									{:else}
										<span class="flex items-center gap-2">
											<span class="inline-block size-3 shrink-0" aria-hidden="true"></span>
											<span>{row.label}</span>
										</span>
									{/if}
								</dt>
								<dd class="min-w-0 text-right font-mono text-xs break-words">
									{#if row.chips !== undefined}
										{#if row.chips.length}
											<span class="flex flex-wrap justify-end gap-1">
												{#each row.chips as chip (chip)}
													<span class="rounded bg-base-200 px-1.5 py-0.5 text-[11px] leading-4">
														{chip}
													</span>
												{/each}
											</span>
										{:else}
											<span class="text-base-content/50">{m.installCount_none()}</span>
										{/if}
									{:else}
										<span
											class="{row.value?.includes('\n') ? 'whitespace-pre-line' : ''} {row.omitted
												? 'italic'
												: ''} {row.muted ? 'text-base-content/50' : ''}"
										>
											{row.value}
										</span>
									{/if}
								</dd>
							</div>
						{/each}
					</dl>
				</section>
			{/each}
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
