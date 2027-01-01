<script lang="ts">
	/**
	 * Smart-list filters as a list of rows: each row names one filter, shows its
	 * current value at a glance and opens in place to edit it. Rows can be
	 * removed and the unused ones added back, so the list only shows what it uses.
	 */
	import { withBase } from '#lib/paths.js';
	import * as m from '#lib/paraglide/messages.js';
	import { localOptions } from '#lib/utils/language-names.js';
	import type { SmartListMediaType } from '#lib/server/smartlists/types.js';
	import type { SmartListFilters } from '#lib/server/db/schema.js';
	import { onMount, untrack } from 'svelte';
	import { SvelteSet } from 'svelte/reactivity';
	import { page } from '$app/state';
	import { TMDB } from '#lib/config/constants.js';
	import { getSmartListHelpers } from '#lib/api/smartlists.js';
	import {
		Bookmark,
		CalendarDays,
		ChevronDown,
		Clock,
		Globe,
		List,
		Plus,
		RadioTower,
		Search,
		Star,
		Tv,
		Users,
		X
	} from '@lucide/svelte';
	import GenreFilter from './GenreFilter.svelte';
	import ChipSelector from './ChipSelector.svelte';
	import NumericRangeFilter from './NumericRangeFilter.svelte';
	import PeopleSelector from './PeopleSelector.svelte';
	import KeywordSelector from './KeywordSelector.svelte';

	interface Props {
		mediaType: SmartListMediaType;
		filters: SmartListFilters;
	}

	let { mediaType, filters = $bindable() }: Props = $props();

	$effect(() => {
		if (!filters.watchRegion) {
			filters.watchRegion = page.data.defaultRegion || TMDB.DEFAULT_REGION;
		}
	});

	type FilterKey =
		| 'years'
		| 'rating'
		| 'genres'
		| 'language'
		| 'runtime'
		| 'tvstatus'
		| 'certification'
		| 'people'
		| 'keywords'
		| 'streaming';

	let openRow = $state<FilterKey | null>(null);
	let addOpen = $state(false);
	/** Base rows the user took out of this list. */
	const removedBase = new SvelteSet<FilterKey>();
	/** Extra rows the user added (some may carry a value from a saved list). */
	let extraRows = $state<FilterKey[]>([]);

	const baseRows = $derived<FilterKey[]>(
		mediaType === 'movie'
			? ['years', 'rating', 'genres', 'language', 'runtime']
			: ['years', 'rating', 'genres', 'language', 'tvstatus']
	);
	const extraCatalog: FilterKey[] = ['certification', 'people', 'keywords', 'streaming'];

	let genres = $state<Array<{ id: number; name: string }>>([]);
	let loadingGenres = $state(false);
	let providers = $state<Array<{ provider_id: number; provider_name: string; logo_path: string }>>(
		[]
	);
	let loadingProviders = $state(false);
	let certifications = $state<Array<{ certification: string; meaning: string; order: number }>>([]);
	let loadingCertifications = $state(false);
	let languages = $state<Array<{ code: string; name: string }>>([]);
	let loadingLanguages = $state(false);
	let countries = $state<Array<{ code: string; name: string }>>([]);
	let loadingCountries = $state(false);

	let selectedPeople = $state<Array<{ id: number; name: string; type: 'cast' | 'crew' }>>([]);
	let selectedKeywords = $state<Array<{ id: number; name: string; exclude: boolean }>>([]);

	$effect(() => {
		loadGenres();
		loadProviders();
		loadCertifications();
	});

	// Languages and countries don't depend on the media type or region, so load
	// them once. As an effect, each loader's `length` check made it track both
	// lists: the first response re-ran it and re-sent the other, still pending.
	onMount(() => {
		void loadLanguages();
		void loadCountries();
	});

	$effect(() => {
		const castIds = filters.withCast ?? [];
		const crewIds = filters.withCrew ?? [];
		selectedPeople = [
			...castIds.map((id) => ({
				id,
				name: m.smartlists_filter_unknownPerson({ id }),
				type: 'cast' as const
			})),
			...crewIds.map((id) => ({
				id,
				name: m.smartlists_filter_unknownPerson({ id }),
				type: 'crew' as const
			}))
		];
	});

	$effect(() => {
		const withIds = filters.withKeywords ?? [];
		const withoutIds = filters.withoutKeywords ?? [];
		selectedKeywords = [
			...withIds.map((id) => ({
				id,
				name: m.smartlists_filter_unknownKeyword({ id }),
				exclude: false
			})),
			...withoutIds.map((id) => ({
				id,
				name: m.smartlists_filter_unknownKeyword({ id }),
				exclude: true
			}))
		];
	});

	// A saved list can carry filters outside the base rows; surface those rows.
	$effect(() => {
		const present: FilterKey[] = [];
		if (filters.certification) present.push('certification');
		if ((filters.withCast?.length ?? 0) + (filters.withCrew?.length ?? 0) > 0)
			present.push('people');
		if ((filters.withKeywords?.length ?? 0) + (filters.withoutKeywords?.length ?? 0) > 0)
			present.push('keywords');
		if ((filters.withWatchProviders?.length ?? 0) > 0) present.push('streaming');
		untrack(() => {
			const missing = present.filter((key) => !extraRows.includes(key));
			if (missing.length > 0) extraRows = [...extraRows, ...missing];
		});
	});

	const visibleRows = $derived<FilterKey[]>([
		...baseRows.filter((key) => !removedBase.has(key)),
		...extraRows
	]);
	const addableRows = $derived<FilterKey[]>(
		extraCatalog.filter((key) => !visibleRows.includes(key))
	);

	function rowLabel(key: FilterKey): string {
		switch (key) {
			case 'years':
				return m.smartlists_filter_years();
			case 'rating':
				return m.smartlists_filter_ratingVotes();
			case 'genres':
				return m.smartlists_filter_genres();
			case 'language':
				return m.smartlists_filter_originalLanguage();
			case 'runtime':
				return m.smartlists_filter_runtime();
			case 'tvstatus':
				return m.smartlists_filter_showStatus();
			case 'certification':
				return m.smartlists_filter_ageRating();
			case 'people':
				return m.smartlists_filter_people();
			case 'keywords':
				return m.smartlists_filter_keywords();
			case 'streaming':
				return m.smartlists_filter_streamingPlatforms();
		}
	}

	function rowSummary(key: FilterKey): string {
		switch (key) {
			case 'years': {
				const { yearMin, yearMax } = filters;
				if (yearMin && yearMax)
					return m.smartlists_facts_yearsRange({ min: yearMin, max: yearMax });
				if (yearMin) return m.smartlists_facts_yearsFrom({ min: yearMin });
				if (yearMax) return m.smartlists_facts_yearsUpTo({ max: yearMax });
				return '';
			}
			case 'rating': {
				const parts: string[] = [];
				if (filters.voteAverageMin) parts.push(`${filters.voteAverageMin}+`);
				if (filters.voteCountMin)
					parts.push(m.smartlists_facts_votes({ count: filters.voteCountMin }));
				return parts.join(' · ');
			}
			case 'genres': {
				const included = (filters.withGenres ?? [])
					.map((id) => genres.find((genre) => genre.id === id)?.name)
					.filter(Boolean);
				const excluded = (filters.withoutGenres ?? [])
					.map((id) => genres.find((genre) => genre.id === id)?.name)
					.filter(Boolean);
				const parts: string[] = [];
				if (included.length) parts.push(included.join(', '));
				if (excluded.length) parts.push(`not ${excluded.join(', ')}`);
				return parts.join(' · ');
			}
			case 'language':
				return filters.withOriginalLanguage
					? (languages.find((lang) => lang.code === filters.withOriginalLanguage)?.name ??
							filters.withOriginalLanguage)
					: '';
			case 'runtime': {
				if (filters.runtimeMin && filters.runtimeMax)
					return m.smartlists_facts_runtimeRange({
						min: filters.runtimeMin,
						max: filters.runtimeMax
					});
				if (filters.runtimeMin) return m.smartlists_facts_runtimeMin({ min: filters.runtimeMin });
				if (filters.runtimeMax) return m.smartlists_facts_runtimeMax({ max: filters.runtimeMax });
				return '';
			}
			case 'tvstatus':
				return filters.withStatus ? statusLabel(filters.withStatus) : '';
			case 'certification':
				return filters.certification ?? '';
			case 'people':
				return selectedPeople.map((person) => person.name).join(', ');
			case 'keywords':
				return selectedKeywords
					.map((keyword) => (keyword.exclude ? `not ${keyword.name}` : keyword.name))
					.join(', ');
			case 'streaming': {
				const names = (filters.withWatchProviders ?? [])
					.map((id) => providers.find((provider) => provider.provider_id === id)?.provider_name)
					.filter(Boolean);
				if (!names.length) return '';
				const region = filters.watchRegion ?? 'US';
				return `${names.join(', ')} · ${region}`;
			}
		}
	}

	function statusLabel(value: string): string {
		switch (value) {
			case '0':
				return m.smartlists_filter_returningSeries();
			case '1':
				return m.smartlists_filter_planned();
			case '2':
				return m.smartlists_filter_inProduction();
			case '3':
				return m.smartlists_filter_ended();
			case '4':
				return m.smartlists_filter_canceled();
			case '5':
				return m.smartlists_filter_pilot();
			default:
				return value;
		}
	}

	function toggleRow(key: FilterKey) {
		openRow = openRow === key ? null : key;
		addOpen = false;
	}

	function addRow(key: FilterKey) {
		if (key === 'certification' || key === 'people' || key === 'keywords' || key === 'streaming') {
			if (!extraRows.includes(key)) extraRows = [...extraRows, key];
		} else {
			removedBase.delete(key);
		}
		openRow = key;
		addOpen = false;
	}

	function removeRow(key: FilterKey) {
		switch (key) {
			case 'years':
				filters.yearMin = undefined;
				filters.yearMax = undefined;
				break;
			case 'rating':
				filters.voteAverageMin = undefined;
				filters.voteCountMin = undefined;
				break;
			case 'genres':
				filters.withGenres = [];
				filters.withoutGenres = [];
				break;
			case 'language':
				filters.withOriginalLanguage = '';
				break;
			case 'runtime':
				filters.runtimeMin = undefined;
				filters.runtimeMax = undefined;
				break;
			case 'tvstatus':
				filters.withStatus = '';
				break;
			case 'certification':
				filters.certification = '';
				extraRows = extraRows.filter((row) => row !== key);
				break;
			case 'people':
				filters.withCast = [];
				filters.withCrew = [];
				selectedPeople = [];
				extraRows = extraRows.filter((row) => row !== key);
				break;
			case 'keywords':
				filters.withKeywords = [];
				filters.withoutKeywords = [];
				selectedKeywords = [];
				extraRows = extraRows.filter((row) => row !== key);
				break;
			case 'streaming':
				filters.withWatchProviders = [];
				extraRows = extraRows.filter((row) => row !== key);
				break;
		}
		if (baseRows.includes(key)) {
			removedBase.add(key);
		}
		if (openRow === key) openRow = null;
	}

	async function loadGenres() {
		loadingGenres = true;
		try {
			const result = await getSmartListHelpers({ helper: 'genres', type: mediaType });
			genres = result as unknown as Array<{ id: number; name: string }>;
		} finally {
			loadingGenres = false;
		}
	}

	async function loadProviders() {
		loadingProviders = true;
		try {
			const result = await getSmartListHelpers({
				helper: 'providers',
				type: mediaType,
				region: filters.watchRegion ?? (page.data.defaultRegion || TMDB.DEFAULT_REGION)
			});
			providers = result as unknown as Array<{
				provider_id: number;
				provider_name: string;
				logo_path: string;
			}>;
		} finally {
			loadingProviders = false;
		}
	}

	async function loadCertifications() {
		loadingCertifications = true;
		try {
			const result = await getSmartListHelpers({ helper: 'certifications', type: mediaType });
			certifications = result as unknown as Array<{
				certification: string;
				meaning: string;
				order: number;
			}>;
			certifications.sort((a, b) => a.order - b.order);
		} finally {
			loadingCertifications = false;
		}
	}

	async function loadLanguages() {
		if (languages.length > 0) return;
		loadingLanguages = true;
		try {
			const result = await getSmartListHelpers({ helper: 'languages' });
			languages = localOptions(
				'language',
				(result as unknown as Array<{ iso_639_1: string; english_name: string }>).map(
					({ iso_639_1, english_name }) => ({ code: iso_639_1, name: english_name })
				)
			);
		} finally {
			loadingLanguages = false;
		}
	}

	async function loadCountries() {
		if (countries.length > 0) return;
		loadingCountries = true;
		try {
			const result = await getSmartListHelpers({ helper: 'countries' });
			countries = localOptions(
				'region',
				(result as unknown as Array<{ iso_3166_1: string; english_name: string }>).map(
					({ iso_3166_1, english_name }) => ({ code: iso_3166_1, name: english_name })
				)
			);
		} finally {
			loadingCountries = false;
		}
	}

	function toggleGenre(genreId: number, include: boolean) {
		if (include) {
			const current = filters.withGenres ?? [];
			if (current.includes(genreId)) {
				filters.withGenres = current.filter((id) => id !== genreId);
			} else {
				filters.withGenres = [...current, genreId];
				if (filters.withoutGenres?.includes(genreId)) {
					filters.withoutGenres = filters.withoutGenres.filter((id) => id !== genreId);
				}
			}
		} else {
			const current = filters.withoutGenres ?? [];
			if (current.includes(genreId)) {
				filters.withoutGenres = current.filter((id) => id !== genreId);
			} else {
				filters.withoutGenres = [...current, genreId];
				if (filters.withGenres?.includes(genreId)) {
					filters.withGenres = filters.withGenres.filter((id) => id !== genreId);
				}
			}
		}
	}

	function toggleProvider(providerId: number) {
		const current = filters.withWatchProviders ?? [];
		if (current.includes(providerId)) {
			filters.withWatchProviders = current.filter((id) => id !== providerId);
		} else {
			filters.withWatchProviders = [...current, providerId];
		}
	}

	function isProviderSelected(providerId: number): boolean {
		return (filters.withWatchProviders ?? []).includes(providerId);
	}

	function addPerson(person: { id: number; name: string }, type: 'cast' | 'crew') {
		if (type === 'cast') {
			if (!filters.withCast?.includes(person.id)) {
				filters.withCast = [...(filters.withCast ?? []), person.id];
				selectedPeople = [...selectedPeople, { id: person.id, name: person.name, type: 'cast' }];
			}
		} else {
			if (!filters.withCrew?.includes(person.id)) {
				filters.withCrew = [...(filters.withCrew ?? []), person.id];
				selectedPeople = [...selectedPeople, { id: person.id, name: person.name, type: 'crew' }];
			}
		}
	}

	function removePerson(personId: number, type: 'cast' | 'crew') {
		if (type === 'cast') {
			filters.withCast = (filters.withCast ?? []).filter((id) => id !== personId);
		} else {
			filters.withCrew = (filters.withCrew ?? []).filter((id) => id !== personId);
		}
		selectedPeople = selectedPeople.filter((p) => !(p.id === personId && p.type === type));
	}

	function addKeyword(keyword: { id: number; name: string }, exclude: boolean) {
		if (exclude) {
			if (!filters.withoutKeywords?.includes(keyword.id)) {
				filters.withoutKeywords = [...(filters.withoutKeywords ?? []), keyword.id];
				selectedKeywords = [
					...selectedKeywords,
					{ id: keyword.id, name: keyword.name, exclude: true }
				];
			}
		} else {
			if (!filters.withKeywords?.includes(keyword.id)) {
				filters.withKeywords = [...(filters.withKeywords ?? []), keyword.id];
				selectedKeywords = [
					...selectedKeywords,
					{ id: keyword.id, name: keyword.name, exclude: false }
				];
			}
		}
	}

	function removeKeyword(keywordId: number, exclude: boolean) {
		if (exclude) {
			filters.withoutKeywords = (filters.withoutKeywords ?? []).filter((id) => id !== keywordId);
		} else {
			filters.withKeywords = (filters.withKeywords ?? []).filter((id) => id !== keywordId);
		}
		selectedKeywords = selectedKeywords.filter(
			(k) => !(k.id === keywordId && k.exclude === exclude)
		);
	}
</script>

<div class="rounded-xl border border-base-content/10 bg-base-200/20">
	{#each visibleRows as key (key)}
		<div class="border-b border-base-content/10 last:border-b-0">
			<button
				type="button"
				class="flex w-full cursor-pointer items-center gap-2.5 px-3 py-2.5 text-left transition-colors hover:bg-base-200/40"
				aria-expanded={openRow === key}
				onclick={() => toggleRow(key)}
			>
				<span
					class="grid size-7 shrink-0 place-items-center rounded-lg bg-base-100 text-base-content/70"
				>
					{#if key === 'years'}
						<CalendarDays class="h-3.5 w-3.5" />
					{:else if key === 'rating'}
						<Star class="h-3.5 w-3.5" />
					{:else if key === 'genres'}
						<List class="h-3.5 w-3.5" />
					{:else if key === 'language'}
						<Globe class="h-3.5 w-3.5" />
					{:else if key === 'runtime'}
						<Clock class="h-3.5 w-3.5" />
					{:else if key === 'tvstatus'}
						<Tv class="h-3.5 w-3.5" />
					{:else if key === 'certification'}
						<Bookmark class="h-3.5 w-3.5" />
					{:else if key === 'people'}
						<Users class="h-3.5 w-3.5" />
					{:else if key === 'keywords'}
						<Search class="h-3.5 w-3.5" />
					{:else}
						<RadioTower class="h-3.5 w-3.5" />
					{/if}
				</span>
				<span class="text-sm font-semibold">{rowLabel(key)}</span>
				<span
					class="ml-auto truncate pr-2 text-right text-xs {rowSummary(key)
						? 'text-base-content/80'
						: 'text-base-content/40'}"
				>
					{rowSummary(key) || m.smartlists_filter_any()}
				</span>
				<ChevronDown
					class="h-4 w-4 shrink-0 text-base-content/50 transition-transform {openRow === key
						? 'rotate-180'
						: ''}"
				/>
			</button>

			{#if openRow === key}
				<div class="border-t border-base-content/10 bg-base-100/60 px-3 py-3">
					{#if key === 'years'}
						<NumericRangeFilter
							minLabel={m.smartlists_filter_yearFrom()}
							maxLabel={m.smartlists_filter_yearTo()}
							minValue={filters.yearMin}
							maxValue={filters.yearMax}
							minPlaceholder="1900"
							maxPlaceholder={String(new Date().getFullYear())}
							minMin={1900}
							minMax={2030}
							maxMin={1900}
							maxMax={2030}
							onMinChange={(v) => (filters.yearMin = v)}
							onMaxChange={(v) => (filters.yearMax = v)}
						/>
					{:else if key === 'rating'}
						<div class="mb-2 flex flex-wrap gap-1.5">
							{#each [6, 6.5, 7, 7.5, 8] as score (score)}
								<button
									type="button"
									class="badge cursor-pointer {filters.voteAverageMin === score
										? 'badge-primary'
										: 'hover:badge-primary/30 badge-ghost'}"
									onclick={() =>
										(filters.voteAverageMin = filters.voteAverageMin === score ? undefined : score)}
								>
									{score}+
								</button>
							{/each}
						</div>
						<NumericRangeFilter
							minLabel={m.smartlists_filter_minRating()}
							maxLabel={m.smartlists_filter_minVotes()}
							minValue={filters.voteAverageMin}
							maxValue={filters.voteCountMin}
							minPlaceholder="0"
							maxPlaceholder="100"
							minMin={0}
							minMax={10}
							maxMin={0}
							step="0.5"
							onMinChange={(v) => (filters.voteAverageMin = v)}
							onMaxChange={(v) => (filters.voteCountMin = v)}
						/>
					{:else if key === 'genres'}
						<GenreFilter
							{genres}
							withGenres={filters.withGenres ?? []}
							withoutGenres={filters.withoutGenres ?? []}
							genreMode={filters.genreMode ?? 'or'}
							loading={loadingGenres}
							onToggleGenre={toggleGenre}
							onGenreModeChange={(mode) => (filters.genreMode = mode)}
						/>
					{:else if key === 'language'}
						<div class="form-control">
							<label class="label py-1" for="language">
								<span class="label-text text-xs font-medium text-base-content/60">
									{m.smartlists_filter_originalLanguage()}
								</span>
							</label>
							<select
								id="language"
								bind:value={filters.withOriginalLanguage}
								class="select w-full select-sm"
							>
								<option value="">{m.smartlists_filter_anyLanguage()}</option>
								{#if loadingLanguages}
									<option disabled>{m.smartlists_filter_loading()}</option>
								{:else}
									{#each languages as lang (lang.code)}
										<option value={lang.code}>{lang.name}</option>
									{/each}
								{/if}
							</select>
						</div>
					{:else if key === 'runtime'}
						<NumericRangeFilter
							minLabel={m.smartlists_filter_minRuntime()}
							maxLabel={m.smartlists_filter_maxRuntime()}
							minValue={filters.runtimeMin}
							maxValue={filters.runtimeMax}
							minPlaceholder="0"
							maxPlaceholder="300"
							minMin={0}
							maxMin={0}
							onMinChange={(v) => (filters.runtimeMin = v)}
							onMaxChange={(v) => (filters.runtimeMax = v)}
						/>
					{:else if key === 'tvstatus'}
						<div class="form-control">
							<label class="label py-1" for="tvStatus">
								<span class="label-text text-xs font-medium text-base-content/60">
									{m.smartlists_filter_showStatus()}
								</span>
							</label>
							<select id="tvStatus" bind:value={filters.withStatus} class="select w-full select-sm">
								<option value="">{m.smartlists_filter_anyStatus()}</option>
								<option value="0">{m.smartlists_filter_returningSeries()}</option>
								<option value="1">{m.smartlists_filter_planned()}</option>
								<option value="2">{m.smartlists_filter_inProduction()}</option>
								<option value="3">{m.smartlists_filter_ended()}</option>
								<option value="4">{m.smartlists_filter_canceled()}</option>
								<option value="5">{m.smartlists_filter_pilot()}</option>
							</select>
						</div>
					{:else if key === 'certification'}
						<div class="form-control">
							<label class="label py-1" for="certification">
								<span class="label-text text-xs font-medium text-base-content/60">
									{m.smartlists_filter_ageRating()}
								</span>
							</label>
							<select
								id="certification"
								bind:value={filters.certification}
								class="select w-full select-sm"
							>
								<option value="">{m.smartlists_filter_anyRating()}</option>
								{#if loadingCertifications}
									<option disabled>{m.smartlists_filter_loading()}</option>
								{:else}
									{#each certifications as cert (cert.certification)}
										<option value={cert.certification}>{cert.certification}</option>
									{/each}
								{/if}
							</select>
						</div>
					{:else if key === 'people'}
						<PeopleSelector
							{selectedPeople}
							onAddPerson={addPerson}
							onRemovePerson={removePerson}
						/>
					{:else if key === 'keywords'}
						<KeywordSelector
							{selectedKeywords}
							onAddKeyword={addKeyword}
							onRemoveKeyword={removeKeyword}
						/>
					{:else if key === 'streaming'}
						<div class="space-y-3">
							<div class="form-control">
								<label class="label py-1" for="watchRegion">
									<span class="label-text text-xs font-medium text-base-content/60">
										{m.smartlists_filter_region()}
									</span>
								</label>
								<select
									id="watchRegion"
									bind:value={filters.watchRegion}
									class="select w-full select-sm"
									onchange={() => loadProviders()}
								>
									{#if loadingCountries}
										<option disabled>{m.smartlists_filter_loading()}</option>
									{:else}
										{#each countries as country (country.code)}
											<option value={country.code}>{country.name}</option>
										{/each}
									{/if}
								</select>
							</div>
							<ChipSelector
								loading={loadingProviders}
								loadingMessage={m.smartlists_filter_loading()}
								labelText={m.smartlists_filter_availableOn()}
								selectedCount={filters.withWatchProviders?.length ?? 0}
								selectedBadgeClass="badge-primary"
							>
								<div class="grid grid-cols-5 gap-2 sm:grid-cols-6">
									{#each providers.slice(0, 24) as provider (provider.provider_id)}
										<button
											type="button"
											class="relative aspect-square overflow-hidden rounded-lg border-2 transition-all {isProviderSelected(
												provider.provider_id
											)
												? 'border-primary ring-2 ring-primary/30'
												: 'border-base-300 opacity-60 hover:opacity-100'}"
											onclick={() => toggleProvider(provider.provider_id)}
											title={provider.provider_name}
										>
											<img
												src={withBase(`/api/images/tmdb/w92${provider.logo_path}`)}
												alt={provider.provider_name}
												class="h-full w-full object-cover"
											/>
										</button>
									{/each}
								</div>
							</ChipSelector>
						</div>
					{/if}

					<div class="mt-3 flex justify-end">
						<button
							type="button"
							class="btn gap-1 btn-ghost text-base-content/60 btn-xs"
							onclick={() => removeRow(key)}
						>
							<X class="h-3 w-3" />
							{m.smartlists_editor_removeFilter()}
						</button>
					</div>
				</div>
			{/if}
		</div>
	{/each}
</div>

{#if addableRows.length > 0}
	<div class="relative mt-3 inline-block">
		<button
			type="button"
			class="btn gap-1 btn-outline btn-sm"
			aria-expanded={addOpen}
			onclick={() => (addOpen = !addOpen)}
		>
			<Plus class="h-4 w-4" />
			{m.smartlists_editor_addFilter()}
		</button>
		{#if addOpen}
			<ul
				class="menu absolute bottom-full left-0 z-30 mb-1 w-52 rounded-box border border-base-content/10 bg-base-100 p-2 shadow-xl"
			>
				{#each addableRows as key (key)}
					<li>
						<button type="button" onclick={() => addRow(key)}>{rowLabel(key)}</button>
					</li>
				{/each}
			</ul>
		{/if}
	</div>
{/if}
