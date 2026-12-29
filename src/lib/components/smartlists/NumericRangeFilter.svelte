<script lang="ts">
	interface Props {
		minLabel: string;
		maxLabel: string;
		minValue: number | undefined;
		maxValue: number | undefined;
		minPlaceholder?: string;
		maxPlaceholder?: string;
		minMin?: number;
		minMax?: number;
		maxMin?: number;
		maxMax?: number;
		step?: string;
		onMinChange: (value: number | undefined) => void;
		onMaxChange: (value: number | undefined) => void;
	}

	let {
		minLabel,
		maxLabel,
		minValue,
		maxValue,
		minPlaceholder = '',
		maxPlaceholder = '',
		minMin,
		minMax,
		maxMin,
		maxMax,
		step,
		onMinChange,
		onMaxChange
	}: Props = $props();

	function createClientSafeId(): string {
		if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
			return crypto.randomUUID().slice(0, 8);
		}

		return Math.random().toString(36).slice(2, 10);
	}

	const id = createClientSafeId();

	function handleMinInput(e: Event) {
		const target = e.target as HTMLInputElement;
		onMinChange(target.value ? Number(target.value) : undefined);
	}

	function handleMaxInput(e: Event) {
		const target = e.target as HTMLInputElement;
		onMaxChange(target.value ? Number(target.value) : undefined);
	}
</script>

<div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
	<div class="form-control">
		<label class="label py-1" for="{id}-min">
			<span class="label-text text-xs font-medium text-base-content/60">
				{minLabel}
			</span>
		</label>
		<input
			type="number"
			id="{id}-min"
			value={minValue ?? ''}
			placeholder={minPlaceholder}
			min={minMin}
			max={minMax}
			{step}
			class="input-bordered input w-full input-sm"
			oninput={handleMinInput}
		/>
	</div>
	<div class="form-control">
		<label class="label py-1" for="{id}-max">
			<span class="label-text text-xs font-medium text-base-content/60">
				{maxLabel}
			</span>
		</label>
		<input
			type="number"
			id="{id}-max"
			value={maxValue ?? ''}
			placeholder={maxPlaceholder}
			min={maxMin}
			max={maxMax}
			{step}
			class="input-bordered input w-full input-sm"
			oninput={handleMaxInput}
		/>
	</div>
</div>
