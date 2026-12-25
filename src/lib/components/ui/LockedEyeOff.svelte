<script lang="ts">
	import { EyeOff, Lock } from '@lucide/svelte';

	/** Unmonitored, but not changeable here: a parent is unmonitored. */
	let { size = 16, class: className = '' }: { size?: number | string; class?: string } = $props();
</script>

<span class="relative inline-flex shrink-0 {className}">
	<EyeOff {size} />
	<span class="absolute -right-1 -bottom-1 rounded-full bg-base-100 p-px">
		<Lock size={Number(size) * 0.6} strokeWidth={3} />
	</span>
</span>
