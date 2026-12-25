<script lang="ts">
	import { Eye, Lock } from '@lucide/svelte';

	/** Monitored, but not changeable here: a parent is unmonitored. */
	let { size = 16, class: className = '' }: { size?: number | string; class?: string } = $props();
</script>

<span class="relative inline-flex shrink-0 {className}">
	<Eye {size} />
	<span class="absolute -right-1 -bottom-1 rounded-full bg-base-100 p-px">
		<Lock size={Number(size) * 0.6} strokeWidth={3} />
	</span>
</span>
