<script lang="ts">
	import {
		Database,
		Globe,
		Loader2,
		Check,
		AlertCircle,
		FileUp,
		CheckCircle2
	} from '@lucide/svelte';
	import type { SmartListMediaType } from '#lib/server/smartlists/types.js';
	import * as m from '#lib/paraglide/messages.js';
	import { onMount } from 'svelte';
	import {
		getSmartListPresets,
		importSmartListCsv,
		testExternalList
	} from '#lib/api/smartlists.js';
	import type { CsvImportResult, CsvImportSnapshot } from '#lib/server/smartlists/import/types.js';

	const CSV_IMPORT = 'csv-import';

	// Types
	interface PresetSetting {
		name: string;
		label: string;
		type: 'number' | 'string' | 'boolean' | 'select';
		min?: number;
		max?: number;
		default?: number | string | boolean;
		options?: Array<{ value: string | number; label: string }>;
		helpText?: string;
	}

	interface ExternalListPreset {
		id: string;
		provider: string;
		providerName: string;
		name: string;
		description: string;
		icon: string;
		url: string;
		isDefault: boolean;
		settings: PresetSetting[];
	}

	// Props
	interface Props {
		/** Widened for the editor's shared source state; this panel renders video sources. */
		sourceType:
			| 'tmdb-discover'
			| 'external-json'
			| 'playlist'
			| 'musicbrainz-new-releases'
			| 'user-listening';
		presetId?: string;
		presetProvider?: string;
		presetSettings?: Record<string, unknown>;
		customUrl?: string;
		customHeaders?: Record<string, string>;
		csvImport?: CsvImportSnapshot;
		mediaType: SmartListMediaType;
		onChange?: (data: {
			sourceType:
				| 'tmdb-discover'
				| 'external-json'
				| 'playlist'
				| 'musicbrainz-new-releases'
				| 'user-listening';
			presetId?: string;
			presetProvider?: string;
			presetSettings?: Record<string, unknown>;
			customUrl?: string;
			customHeaders?: Record<string, string>;
			csvImport?: CsvImportSnapshot;
		}) => void;
	}

	let {
		sourceType = $bindable('tmdb-discover'),
		presetId = $bindable(),
		presetProvider = $bindable(),
		presetSettings = $bindable({}),
		customUrl = $bindable(),
		customHeaders = $bindable({}),
		csvImport = $bindable(),
		mediaType,
		onChange
	}: Props = $props();

	// State
	let presets = $state<ExternalListPreset[]>([]);
	let loading = $state(true);
	let error = $state<string | null>(null);
	let selectedPreset = $state<ExternalListPreset | null>(null);
	let headersText = $state('{}');
	let testing = $state(false);
	let testResult = $state<{ success: boolean; message: string; itemCount?: number } | null>(null);
	let csvImporting = $state(false);
	let csvError = $state<string | null>(null);
	let csvResult = $state<CsvImportResult | null>(null);
	const isCsvImport = $derived(
		sourceType === 'external-json' && !presetId && presetProvider === CSV_IMPORT
	);

	// Fetch presets on mount
	onMount(async () => {
		try {
			presets = (await getSmartListPresets()) as unknown as ExternalListPreset[];

			// Initialize selected preset if presetId is provided
			if (presetId && presetId !== 'custom') {
				selectedPreset = presets.find((p) => p.id === presetId) || null;
				if (selectedPreset) {
					presetProvider = selectedPreset.provider;
					// Initialize preset settings with defaults
					const defaults: Record<string, unknown> = {};
					for (const setting of selectedPreset.settings) {
						defaults[setting.name] = setting.default;
					}
					presetSettings = { ...defaults, ...presetSettings };
					// Emit change to notify parent
					emitChange();
				}
			}

			// Initialize headers text
			if (customHeaders && Object.keys(customHeaders).length > 0) {
				headersText = JSON.stringify(customHeaders, null, 2);
			}
		} catch (e) {
			error = e instanceof Error ? e.message : m.smartlists_error_loadPresets();
		} finally {
			loading = false;
		}
	});

	// Handle source selection change
	function handleSourceChange(value: string) {
		testResult = null;

		if (value === 'tmdb-discover') {
			sourceType = 'tmdb-discover';
			presetId = undefined;
			presetProvider = undefined;
			selectedPreset = null;
			customUrl = undefined;
			customHeaders = {};
			headersText = '{}';
		} else if (value === 'custom') {
			sourceType = 'external-json';
			presetId = undefined;
			presetProvider = undefined;
			selectedPreset = null;
			csvImport = undefined;
		} else if (value === CSV_IMPORT) {
			sourceType = 'external-json';
			presetId = undefined;
			presetProvider = CSV_IMPORT;
			selectedPreset = null;
			customUrl = undefined;
			customHeaders = {};
			headersText = '{}';
		} else {
			// It's a preset
			sourceType = 'external-json';
			presetId = value;
			selectedPreset = presets.find((p) => p.id === value) || null;
			presetProvider = selectedPreset?.provider;

			// Initialize preset settings with defaults
			if (selectedPreset) {
				const defaults: Record<string, unknown> = {};
				for (const setting of selectedPreset.settings) {
					defaults[setting.name] = setting.default;
				}
				presetSettings = { ...defaults, ...presetSettings };
			}
		}

		emitChange();
	}

	// Handle preset setting change
	function handleSettingChange(name: string, value: unknown) {
		presetSettings = { ...presetSettings, [name]: value };
		emitChange();
	}

	// Handle custom URL change
	function handleCustomUrlChange(value: string) {
		customUrl = value || undefined;
		emitChange();
	}

	// Handle headers change
	function handleHeadersChange(value: string) {
		headersText = value;
		try {
			const parsed = JSON.parse(value);
			customHeaders = parsed;
			emitChange();
		} catch {
			// Invalid JSON, don't update
		}
	}

	// Emit change event
	function emitChange() {
		onChange?.({
			sourceType,
			presetId,
			presetProvider,
			presetSettings,
			customUrl,
			customHeaders,
			csvImport
		});
	}

	// Upload a CSV export; the server resolves it and nothing is saved until the list is.
	async function handleCsvFile(event: Event & { currentTarget: HTMLInputElement }) {
		const input = event.currentTarget;
		const file = input.files?.[0];
		if (!file) return;

		csvImporting = true;
		csvError = null;
		csvResult = null;
		try {
			const result = await importSmartListCsv(file, mediaType);
			csvResult = result;
			if (result.matchedCount === 0) {
				csvError = m.smartlists_csvImport_noMatches();
			} else {
				csvImport = {
					format: result.format,
					fileName: result.fileName,
					importedAt: result.importedAt,
					totalRows: result.totalRows,
					matchedCount: result.matchedCount,
					unmatchedCount: result.unmatchedCount,
					skippedCount: result.skippedCount,
					items: result.items
				};
				emitChange();
			}
		} catch (e) {
			csvError = e instanceof Error ? e.message : m.smartlists_error_generic();
		} finally {
			csvImporting = false;
			input.value = '';
		}
	}

	function formatLabel(format: CsvImportSnapshot['format']): string {
		return format === 'imdb' ? 'IMDb' : 'Letterboxd';
	}

	// Test connection
	async function testConnection() {
		const hasPreset = !!presetId && presetId !== 'custom';
		const url = selectedPreset?.url || customUrl;
		if (!hasPreset && !url) {
			testResult = { success: false, message: m.smartlists_error_enterUrl() };
			return;
		}

		testing = true;
		testResult = null;

		try {
			const data = (await testExternalList({
				url,
				headers: customHeaders,
				mediaType,
				presetId,
				config: presetSettings
			})) as unknown as { totalCount: number };

			testResult = {
				success: true,
				message: m.smartlists_test_success({ count: data.totalCount }),
				itemCount: data.totalCount
			};
		} catch (e) {
			testResult = {
				success: false,
				message: e instanceof Error ? e.message : m.smartlists_error_generic()
			};
		} finally {
			testing = false;
		}
	}

	type SourceTile = 'tmdb' | 'presets' | 'custom' | 'csv';

	let activeTile = $derived<SourceTile>(
		sourceType === 'tmdb-discover' ? 'tmdb' : isCsvImport ? 'csv' : presetId ? 'presets' : 'custom'
	);

	function chooseTile(tile: SourceTile) {
		if (activeTile === tile) return;
		if (tile === 'tmdb') {
			handleSourceChange('tmdb-discover');
		} else if (tile === 'custom') {
			handleSourceChange('custom');
		} else if (tile === 'csv') {
			handleSourceChange(CSV_IMPORT);
		} else if (presets.length > 0) {
			handleSourceChange(presets[0].id);
		}
	}
</script>

<div class="space-y-3">
	<!-- Source tiles: one per family of source -->
	<div class="grid grid-cols-1 gap-2 sm:grid-cols-2">
		<button
			type="button"
			class="flex items-start gap-2.5 rounded-xl border px-3 py-2.5 text-left transition-colors {activeTile ===
			'tmdb'
				? 'border-primary bg-primary/10'
				: 'border-base-content/10 bg-base-200/30 hover:bg-base-200/60'}"
			onclick={() => chooseTile('tmdb')}
		>
			<span
				class="mt-0.5 grid size-8 shrink-0 place-items-center rounded-lg {activeTile === 'tmdb'
					? 'bg-primary text-primary-content'
					: 'bg-base-100 text-base-content/70'}"
			>
				<Database class="h-4 w-4" />
			</span>
			<span class="min-w-0 flex-1">
				<span class="block text-sm font-semibold">{m.smartlists_source_tmdbDiscover()}</span>
				<span class="mt-0.5 block text-xs text-base-content/60">
					{m.smartlists_source_sub_tmdb()}
				</span>
			</span>
			{#if activeTile === 'tmdb'}
				<CheckCircle2 class="h-4 w-4 shrink-0 text-primary" />
			{/if}
		</button>

		<button
			type="button"
			class="flex items-start gap-2.5 rounded-xl border px-3 py-2.5 text-left transition-colors {activeTile ===
			'presets'
				? 'border-primary bg-primary/10'
				: 'border-base-content/10 bg-base-200/30 hover:bg-base-200/60'}"
			disabled={loading || presets.length === 0}
			onclick={() => chooseTile('presets')}
		>
			<span
				class="mt-0.5 grid size-8 shrink-0 place-items-center rounded-lg {activeTile === 'presets'
					? 'bg-primary text-primary-content'
					: 'bg-base-100 text-base-content/70'}"
			>
				<Globe class="h-4 w-4" />
			</span>
			<span class="min-w-0 flex-1">
				<span class="block text-sm font-semibold">{m.smartlists_source_sub_externalTitle()}</span>
				<span class="mt-0.5 block text-xs text-base-content/60">
					{m.smartlists_source_sub_external()}
				</span>
			</span>
			{#if activeTile === 'presets'}
				<CheckCircle2 class="h-4 w-4 shrink-0 text-primary" />
			{/if}
		</button>

		<button
			type="button"
			class="flex items-start gap-2.5 rounded-xl border px-3 py-2.5 text-left transition-colors {activeTile ===
			'custom'
				? 'border-primary bg-primary/10'
				: 'border-base-content/10 bg-base-200/30 hover:bg-base-200/60'}"
			onclick={() => chooseTile('custom')}
		>
			<span
				class="mt-0.5 grid size-8 shrink-0 place-items-center rounded-lg {activeTile === 'custom'
					? 'bg-primary text-primary-content'
					: 'bg-base-100 text-base-content/70'}"
			>
				<Globe class="h-4 w-4" />
			</span>
			<span class="min-w-0 flex-1">
				<span class="block text-sm font-semibold">{m.smartlists_source_sub_customTitle()}</span>
				<span class="mt-0.5 block text-xs text-base-content/60">
					{m.smartlists_source_sub_custom()}
				</span>
			</span>
			{#if activeTile === 'custom'}
				<CheckCircle2 class="h-4 w-4 shrink-0 text-primary" />
			{/if}
		</button>

		<button
			type="button"
			class="flex items-start gap-2.5 rounded-xl border px-3 py-2.5 text-left transition-colors {activeTile ===
			'csv'
				? 'border-primary bg-primary/10'
				: 'border-base-content/10 bg-base-200/30 hover:bg-base-200/60'}"
			onclick={() => chooseTile('csv')}
		>
			<span
				class="mt-0.5 grid size-8 shrink-0 place-items-center rounded-lg {activeTile === 'csv'
					? 'bg-primary text-primary-content'
					: 'bg-base-100 text-base-content/70'}"
			>
				<FileUp class="h-4 w-4" />
			</span>
			<span class="min-w-0 flex-1">
				<span class="block text-sm font-semibold">{m.smartlists_source_sub_csvTitle()}</span>
				<span class="mt-0.5 block text-xs text-base-content/60">
					{m.smartlists_source_sub_csv()}
				</span>
			</span>
			{#if activeTile === 'csv'}
				<CheckCircle2 class="h-4 w-4 shrink-0 text-primary" />
			{/if}
		</button>
	</div>

	{#if loading}
		<div class="h-9 w-full skeleton"></div>
	{:else if error}
		<div class="alert-sm alert py-2 alert-error">
			<AlertCircle class="h-4 w-4" />
			<span class="text-sm">{error}</span>
		</div>
	{:else if activeTile === 'presets'}
		<div class="form-control">
			<label class="label py-1" for="listSource">
				<span class="label-text text-xs font-medium text-base-content/60">
					{m.smartlists_label_preset()}
				</span>
			</label>
			<select
				id="listSource"
				class="select w-full select-sm"
				value={presetId ?? ''}
				onchange={(e) => handleSourceChange(e.currentTarget.value)}
			>
				{#each presets as preset (preset.id)}
					<option value={preset.id}>{preset.providerName} - {preset.name}</option>
				{/each}
			</select>
		</div>
	{/if}

	<!-- Preset Settings -->
	{#if selectedPreset && selectedPreset.settings.length > 0}
		<div class="space-y-3 rounded-xl border border-base-content/10 bg-base-200/30 p-3">
			<div class="flex items-center gap-2">
				<Globe class="h-4 w-4 text-primary" />
				<span class="font-medium">{selectedPreset.name} {m.smartlists_label_settings()}</span>
			</div>
			<p class="text-xs text-base-content/60">{selectedPreset.description}</p>

			{#each selectedPreset.settings as setting (setting.name)}
				<div class="form-control">
					<label class="label py-1" for={setting.name}>
						<span class="label-text text-xs font-medium">
							{setting.label}
						</span>
					</label>

					{#if setting.type === 'number'}
						<input
							type="range"
							id={setting.name}
							min={setting.min}
							max={setting.max}
							value={presetSettings[setting.name] ?? setting.default}
							oninput={(e) => handleSettingChange(setting.name, parseFloat(e.currentTarget.value))}
							class="range range-primary range-sm"
						/>
						<div class="mt-1 flex justify-between text-xs text-base-content/60">
							<span>{setting.min}</span>
							<span class="font-medium">{presetSettings[setting.name] ?? setting.default}</span>
							<span>{setting.max}</span>
						</div>
					{:else if setting.type === 'boolean'}
						<input
							type="checkbox"
							id={setting.name}
							checked={!!(presetSettings[setting.name] ?? setting.default)}
							onchange={(e) => handleSettingChange(setting.name, e.currentTarget.checked)}
							class="checkbox checkbox-sm checkbox-primary"
						/>
					{:else if setting.type === 'select' && setting.options}
						<select
							id={setting.name}
							class="select w-full select-sm"
							value={presetSettings[setting.name] ?? setting.default}
							onchange={(e) => handleSettingChange(setting.name, e.currentTarget.value)}
						>
							{#each setting.options as opt (opt.value)}
								<option value={opt.value}>{opt.label}</option>
							{/each}
						</select>
					{:else}
						<input
							type="text"
							id={setting.name}
							value={presetSettings[setting.name] ?? setting.default}
							oninput={(e) => handleSettingChange(setting.name, e.currentTarget.value)}
							class="input w-full input-sm"
						/>
					{/if}

					{#if setting.helpText}
						<p class="mt-1 text-xs text-base-content/60">{setting.helpText}</p>
					{/if}
				</div>
			{/each}

			<!-- Info notice about mixed content -->
			<div class="mt-4 rounded-lg border border-info/30 bg-info/10 p-3">
				<div class="flex items-start gap-2">
					<AlertCircle class="mt-0.5 h-4 w-4 text-info" />
					<div class="text-xs text-base-content/80">
						<p class="font-medium">{m.smartlists_info_mixedContentTitle()}</p>
						<p class="mt-1">
							{m.smartlists_info_mixedContentDescription()}
						</p>
					</div>
				</div>
			</div>

			<!-- Test Connection Button for Presets -->
			<div class="flex items-center gap-3 pt-2">
				<button class="btn btn-outline btn-sm" onclick={testConnection} disabled={testing}>
					{#if testing}
						<Loader2 class="h-4 w-4 animate-spin" />
						{m.common_testing()}
					{:else}
						<Globe class="h-4 w-4" />
						{m.action_testConnection()}
					{/if}
				</button>

				{#if testResult}
					<div
						class="flex items-center gap-2 text-sm {testResult.success
							? 'text-success'
							: 'text-error'}"
					>
						{#if testResult.success}
							<Check class="h-4 w-4" />
						{:else}
							<AlertCircle class="h-4 w-4" />
						{/if}
						<span>{testResult.message}</span>
					</div>
				{/if}
			</div>
		</div>
	{/if}

	<!-- CSV Import -->
	{#if isCsvImport}
		<div class="space-y-3 rounded-xl border border-base-content/10 bg-base-200/30 p-3">
			<div class="flex items-center gap-2">
				<FileUp class="h-4 w-4 text-primary" />
				<span class="font-medium">{m.smartlists_csvImport_title()}</span>
			</div>
			<p class="text-xs text-base-content/60">{m.smartlists_csvImport_description()}</p>

			<div class="form-control">
				<label class="label py-1" for="csvImportFile">
					<span class="label-text text-xs font-medium text-base-content/60">
						{m.smartlists_csvImport_chooseFile()}
					</span>
				</label>
				<input
					type="file"
					id="csvImportFile"
					accept=".csv,text/csv"
					class="file-input w-full file-input-sm"
					disabled={csvImporting}
					onchange={handleCsvFile}
				/>
			</div>

			{#if csvImporting}
				<div class="flex items-center gap-2 text-sm text-base-content/70">
					<Loader2 class="h-4 w-4 animate-spin" />
					{m.smartlists_csvImport_matching()}
				</div>
			{/if}

			{#if csvError}
				<div class="flex items-center gap-2 text-sm text-error">
					<AlertCircle class="h-4 w-4" />
					<span>{csvError}</span>
				</div>
			{/if}

			{#if csvResult}
				<div class="space-y-1 text-sm">
					<div class="flex items-center gap-2 {csvResult.matchedCount > 0 ? 'text-success' : ''}">
						{#if csvResult.matchedCount > 0}
							<Check class="h-4 w-4" />
						{/if}
						<span>
							{m.smartlists_csvImport_summary({
								format: formatLabel(csvResult.format),
								matched: csvResult.matchedCount,
								total: csvResult.totalRows
							})}
						</span>
					</div>
					<ul class="ml-6 list-disc text-xs text-base-content/70">
						{#if csvResult.unmatchedCount > 0}
							<li>{m.smartlists_csvImport_unmatched({ count: csvResult.unmatchedCount })}</li>
						{/if}
						{#if csvResult.skippedCount > 0}
							<li>{m.smartlists_csvImport_skipped({ count: csvResult.skippedCount })}</li>
						{/if}
						{#if csvResult.duplicateCount > 0}
							<li>{m.smartlists_csvImport_duplicates({ count: csvResult.duplicateCount })}</li>
						{/if}
						{#if csvResult.truncated}
							<li class="text-warning">
								{m.smartlists_csvImport_truncated({ max: csvResult.rowLimit })}
							</li>
						{/if}
					</ul>
					{#if csvResult.unmatched.length > 0}
						<details class="text-xs">
							<summary class="cursor-pointer text-base-content/70">
								{m.smartlists_csvImport_unmatchedList()}
							</summary>
							<ul class="mt-1 max-h-40 overflow-y-auto pl-4 text-base-content/60">
								{#each csvResult.unmatched as row, i (i)}
									<li>{row.title}{row.year ? ` (${row.year})` : ''}</li>
								{/each}
							</ul>
						</details>
					{/if}
				</div>
			{:else if csvImport && !csvImporting}
				<div class="flex items-center gap-2 text-sm text-base-content/70">
					<Check class="h-4 w-4 text-success" />
					<span>
						{m.smartlists_csvImport_saved({
							count: csvImport.items.length,
							fileName: csvImport.fileName ?? formatLabel(csvImport.format)
						})}
					</span>
				</div>
			{/if}
		</div>
	{/if}

	<!-- Custom URL Configuration -->
	{#if sourceType === 'external-json' && !presetId && !isCsvImport}
		<div class="space-y-4 rounded-xl border border-base-content/10 bg-base-200/30 p-3">
			<div class="flex items-center gap-2">
				<Globe class="h-4 w-4 text-primary" />
				<span class="font-medium">{m.smartlists_customUrlConfig_title()}</span>
			</div>

			<!-- URL Input -->
			<div class="form-control">
				<label class="label py-1" for="customUrl">
					<span class="label-text text-xs font-medium text-base-content/60">
						{m.smartlists_label_jsonUrl()}
					</span>
				</label>
				<input
					type="url"
					id="customUrl"
					value={customUrl || ''}
					oninput={(e) => handleCustomUrlChange(e.currentTarget.value)}
					placeholder="https://example.com/movies.json"
					class="input w-full input-sm"
				/>
				<p class="mt-1 text-xs text-base-content/60">
					{m.smartlists_customUrlConfig_urlDescription()}
				</p>
			</div>

			<!-- Headers (optional) -->
			<div class="form-control">
				<label class="label py-1" for="customHeaders">
					<span class="label-text text-xs font-medium text-base-content/60">
						{m.smartlists_label_customHeaders()}
					</span>
				</label>
				<textarea
					id="customHeaders"
					value={headersText}
					oninput={(e) => handleHeadersChange(e.currentTarget.value)}
					placeholder={`{\n  "Authorization": "Bearer token"\n}`}
					class="textarea h-24 font-mono text-xs"></textarea>
				<p class="mt-1 text-xs text-base-content/60">
					{m.smartlists_customUrlConfig_headersDescription()}
				</p>
			</div>

			<!-- Test Connection Button -->
			<div class="flex items-center gap-3">
				<button
					class="btn btn-outline btn-sm"
					onclick={testConnection}
					disabled={testing || !customUrl}
				>
					{#if testing}
						<Loader2 class="h-4 w-4 animate-spin" />
						{m.common_testing()}
					{:else}
						<Globe class="h-4 w-4" />
						{m.action_testConnection()}
					{/if}
				</button>

				{#if testResult}
					<div
						class="flex items-center gap-2 text-sm {testResult.success
							? 'text-success'
							: 'text-error'}"
					>
						{#if testResult.success}
							<Check class="h-4 w-4" />
						{:else}
							<AlertCircle class="h-4 w-4" />
						{/if}
						<span>{testResult.message}</span>
					</div>
				{/if}
			</div>
		</div>
	{/if}
</div>
