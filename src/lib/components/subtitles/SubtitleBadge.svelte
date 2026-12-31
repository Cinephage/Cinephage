<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import { localLanguageName } from '#lib/utils/language-names.js';

	interface Props {
		language: string;
		isForced?: boolean;
		isHearingImpaired?: boolean;
		format?: string;
		showTooltip?: boolean;
		size?: 'xs' | 'sm' | 'md';
	}

	let {
		language,
		isForced = false,
		isHearingImpaired = false,
		format,
		showTooltip = true,
		size = 'sm'
	}: Props = $props();

	// Use $derived for reactive computed values from props
	const displayCode = $derived(language.toUpperCase().slice(0, 2));
	const fullName = $derived(localLanguageName(language));

	// Build tooltip reactively
	const tooltip = $derived.by(() => {
		const parts = [fullName];
		if (isForced) parts.push(m.settings_languages_profiles_variantForced());
		if (isHearingImpaired) parts.push('SDH/HI');
		if (format) parts.push(format.toUpperCase());
		return parts.join(' - ');
	});

	// Size classes
	const sizeClasses = {
		xs: 'badge-xs text-[10px]',
		sm: 'badge-sm text-xs',
		md: 'text-sm'
	};
</script>

<span
	class={[
		`badge gap-0.5 badge-outline ${sizeClasses[size] ?? ''}`,
		{ 'badge-secondary': isForced, 'badge-info': isHearingImpaired && !isForced }
	]}
	title={showTooltip ? tooltip : undefined}
>
	{displayCode}
	{#if isForced}
		<span class="ml-0.5 text-[8px] opacity-70">F</span>
	{/if}
	{#if isHearingImpaired}
		<span class="ml-0.5 text-[8px] opacity-70">{m.settings_languages_profiles_hi()}</span>
	{/if}
</span>
