<script lang="ts">
	interface Props {
		title: string;
		intro: string;
	}

	let { title, intro }: Props = $props();
</script>

<header class="space-y-1">
	<h1 class="text-2xl font-bold">{title}</h1>
	<p class="text-base-content/70">{intro}</p>
</header>
