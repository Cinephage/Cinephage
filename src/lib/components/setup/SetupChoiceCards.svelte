<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';

	interface Choice {
		id: string;
		name: string;
		description: string;
		recommended?: boolean;
	}

	interface Props {
		legend: string;
		choices: Choice[];
		selected: string | null;
		onSelect: (id: string) => void;
	}

	let { legend, choices, selected, onSelect }: Props = $props();
</script>

<fieldset class="space-y-2">
	<legend class="mb-2 font-medium">{legend}</legend>
	{#each choices as choice (choice.id)}
		<label
			class="flex cursor-pointer items-start gap-3 rounded-lg border p-3 transition-colors {selected ===
			choice.id
				? 'border-primary bg-primary/10'
				: 'border-base-300 hover:bg-base-200'}"
		>
			<input
				type="radio"
				class="radio mt-0.5 radio-sm radio-primary"
				name={legend}
				value={choice.id}
				checked={selected === choice.id}
				onchange={() => onSelect(choice.id)}
			/>
			<span class="min-w-0">
				<span class="flex flex-wrap items-center gap-2 font-medium">
					{choice.name}
					{#if choice.recommended}
						<span class="badge badge-sm badge-primary">{m.setupAssistant_recommended()}</span>
					{/if}
				</span>
				<span class="block text-sm text-base-content/70">{choice.description}</span>
			</span>
		</label>
	{/each}
</fieldset>
