<script lang="ts">
	interface Props {
		title: string;
		class?: string;
	}

	let { title, class: className = '' }: Props = $props();
</script>

<h4 class="border-b border-base-300 pb-2 text-sm font-medium text-base-content/70 {className}">
	{title}
</h4>
