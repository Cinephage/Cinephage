<script lang="ts">
	/**
	 * The metadata block both edit dialogs render: how this item resolves its
	 * language, which locale to force, and whether to prefer the original title.
	 *
	 * It was copied verbatim into the movie and series dialogs, locale table
	 * included; the table and the markup live here now. `idPrefix` keeps the two
	 * forms' element ids distinct when both are mounted.
	 */
	import * as m from '#lib/paraglide/messages.js';
	import { getLocale } from '#lib/paraglide/runtime.js';
	import { localLanguageName } from '#lib/utils/language-names.js';

	interface Props {
		/** Element id prefix - `movie` or `series`. */
		idPrefix: string;
		mode?: 'inherit' | 'original' | 'explicit';
		value?: string | null;
		preferOriginalTitle?: boolean | null;
	}

	let {
		idPrefix,
		mode = $bindable('inherit'),
		value = $bindable<string | null>('en-US'),
		preferOriginalTitle = $bindable<boolean | null>(null)
	}: Props = $props();

	const LOCALES = [
		'ar-SA',
		'zh-CN',
		'zh-TW',
		'da-DK',
		'nl-NL',
		'en-US',
		'fi-FI',
		'fr-FR',
		'de-DE',
		'he-IL',
		'hi-IN',
		'it-IT',
		'ja-JP',
		'ko-KR',
		'no-NO',
		'pl-PL',
		'pt-BR',
		'ru-RU',
		'es-ES',
		'sv-SE',
		'th-TH',
		'tr-TR'
	];
	// The region only matters where the same language comes in two scripts or varieties.
	const localeOptions = LOCALES.map((locale) => ({
		value: locale,
		label: localLanguageName(/^(zh|pt)-/.test(locale) ? locale : locale.split('-')[0])
	})).sort((a, b) => a.label.localeCompare(b.label, getLocale()));
</script>

<section>
	<h4
		class="mb-3 border-b border-base-300 pb-1.5 text-xs font-semibold tracking-wider text-base-content/50 uppercase"
	>
		{m.library_metadata_section()}
	</h4>
	<div class="grid grid-cols-2 gap-3">
		<div class="form-control w-full">
			<label class="label py-0.5" for="{idPrefix}-metadata-language-mode">
				<span class="label-text text-xs text-base-content/80">
					{m.library_metadata_languageLabel()}
				</span>
			</label>
			<select
				id="{idPrefix}-metadata-language-mode"
				bind:value={mode}
				class="select-bordered select w-full select-sm"
			>
				<option value="inherit">{m.library_metadata_inheritGlobal()}</option>
				<option value="original">{m.library_metadata_originalLanguage()}</option>
				<option value="explicit">{m.library_metadata_explicitLocale()}</option>
			</select>
		</div>
		<div class="form-control w-full">
			<label class="label py-0.5" for="{idPrefix}-metadata-language-value">
				<span class="label-text text-xs text-base-content/80">{m.library_metadata_locale()}</span>
			</label>
			<select
				id="{idPrefix}-metadata-language-value"
				bind:value
				disabled={mode !== 'explicit'}
				class="select-bordered select w-full select-sm"
			>
				{#each localeOptions as option (option.value)}
					<option value={option.value}>{option.label}</option>
				{/each}
			</select>
		</div>
		<div class="col-span-2 flex items-center justify-between gap-2">
			<label class="label cursor-pointer">
				<span class="label-text text-xs text-base-content/80">
					{m.library_metadata_preferOriginalTitle()}
				</span>
				<input
					type="checkbox"
					class="toggle toggle-primary toggle-sm"
					checked={preferOriginalTitle === true}
					onchange={(event) => (preferOriginalTitle = event.currentTarget.checked)}
				/>
			</label>
			{#if preferOriginalTitle !== null}
				<button
					type="button"
					class="btn btn-ghost btn-xs"
					onclick={() => (preferOriginalTitle = null)}
				>
					{m.library_subtitleRequirements_reset()}
				</button>
			{/if}
		</div>
	</div>
</section>
