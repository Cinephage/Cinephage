<script lang="ts">
	import { untrack } from 'svelte';
	import * as m from '#lib/paraglide/messages.js';
	import { ModalWrapper, ModalHeader, ModalFooter } from '#lib/components/ui/modal/index.js';
	import { FormInput, FormSelect } from '#lib/components/ui/form/index.js';
	import {
		cleanupRuleSchema,
		type CleanupAction,
		type CleanupCondition,
		type CleanupOverview,
		type CleanupRule,
		type CleanupRuleInput,
		type CleanupScope
	} from '#lib/shared/cleanup.js';
	import { describeMatch } from './labels.js';

	interface Props {
		/** The rule to change; none adds one. */
		rule: CleanupRule | null;
		libraries: CleanupOverview['libraries'];
		saving: boolean;
		onSave: (rule: CleanupRuleInput) => void;
		onClose: () => void;
	}

	let { rule, libraries, saving, onSave, onClose }: Props = $props();

	const initial = untrack(() => rule);
	let name = $state(initial?.name ?? '');
	let scope = $state<CleanupScope>(initial?.scope ?? 'movie');
	let condition = $state<CleanupCondition>(initial?.condition ?? 'watched');
	let days = $state(initial?.days ?? 30);
	let action = $state<CleanupAction>(initial?.action ?? 'files');
	let libraryId = $state(initial?.libraryId ?? '');
	let graceDays = $state(initial?.graceDays ?? 7);

	const isEpisode = $derived(scope === 'episode');
	const choices = $derived(
		libraries.filter(({ mediaType }) => mediaType === (scope === 'movie' ? 'movie' : 'tv'))
	);
	const criteria = $derived({
		scope,
		condition: isEpisode ? ('watched' as const) : condition,
		days,
		action: isEpisode ? ('files' as const) : action,
		libraryId: choices.some(({ id }) => id === libraryId) ? libraryId : null
	});
	const parsed = $derived(
		cleanupRuleSchema.safeParse({
			...criteria,
			graceDays,
			name: name.trim() || (Number.isFinite(days) ? describeMatch(criteria).slice(0, 100) : '')
		})
	);
</script>

<ModalWrapper open {onClose} maxWidth="lg" labelledBy="cleanup-rule-title">
	<ModalHeader
		id="cleanup-rule-title"
		title={rule ? m.cleanup_editRule() : m.cleanup_addRule()}
		{onClose}
	/>
	<div class="space-y-3">
		<div class="grid gap-3 sm:grid-cols-2">
			<FormSelect
				id="cleanup-scope"
				label={m.cleanup_scope()}
				bind:value={scope}
				options={[
					{ value: 'movie', label: m.common_movies() },
					{ value: 'episode', label: m.cleanup_scopeEpisode() },
					{ value: 'series', label: m.cleanup_scopeSeries() }
				]}
			/>
			<FormSelect
				id="cleanup-library"
				label={m.cleanup_library()}
				bind:value={libraryId}
				options={[
					{ value: '', label: m.cleanup_allLibraries() },
					...choices.map((library) => ({ value: library.id, label: library.name }))
				]}
			/>
			{#if !isEpisode}
				<FormSelect
					id="cleanup-condition"
					label={m.cleanup_condition()}
					bind:value={condition}
					options={[
						{ value: 'watched', label: m.cleanup_conditionWatched() },
						{ value: 'unwatched', label: m.cleanup_conditionUnwatched() }
					]}
				/>
			{/if}
			<FormInput
				id="cleanup-days"
				type="number"
				min={1}
				max={3650}
				label={m.cleanup_days()}
				bind:value={days}
				helpText={criteria.condition === 'watched'
					? m.cleanup_daysWatchedHelp()
					: m.cleanup_daysUnwatchedHelp()}
			/>
			{#if !isEpisode}
				<FormSelect
					id="cleanup-action"
					label={m.cleanup_action()}
					bind:value={action}
					options={[
						{ value: 'files', label: m.cleanup_actionFiles() },
						{ value: 'title', label: m.cleanup_actionTitle() }
					]}
					helpText={action === 'title' ? m.cleanup_actionTitleHelp() : m.cleanup_actionFilesHelp()}
				/>
			{/if}
			<FormInput
				id="cleanup-grace"
				type="number"
				min={1}
				max={90}
				label={m.cleanup_grace()}
				bind:value={graceDays}
				helpText={m.cleanup_graceHelp()}
			/>
		</div>
		<FormInput
			id="cleanup-name"
			label={m.common_name()}
			bind:value={name}
			placeholder={Number.isFinite(days) ? describeMatch(criteria) : ''}
		/>
		{#if rule?.enabled}
			<p class="text-xs text-warning">{m.cleanup_editTurnsOff()}</p>
		{/if}
	</div>
	<ModalFooter
		onCancel={onClose}
		onSave={() => parsed.success && onSave(parsed.data)}
		{saving}
		saveDisabled={!parsed.success}
	/>
</ModalWrapper>
