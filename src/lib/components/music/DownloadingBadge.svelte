<script lang="ts">
	/** The series header's downloading badge, for an album or an artist. */
	import { Download } from '@lucide/svelte';
	import { withBase } from '#lib/paths.js';

	interface Props {
		albumId?: string;
		artistId?: string;
	}

	let { albumId, artistId }: Props = $props();

	const POLL_MS = 5_000;
	let downloading = $state(0);

	$effect(() => {
		const query = albumId ? `albumId=${albumId}` : `artistId=${artistId}`;
		let stopped = false;
		downloading = 0;
		async function refresh() {
			const response = await fetch(withBase(`/api/music/downloads?${query}`)).catch(() => null);
			const body = response?.ok ? await response.json().catch(() => null) : null;
			if (!stopped && body) downloading = body.downloading;
		}
		void refresh();
		const timer = setInterval(refresh, POLL_MS);
		return () => {
			stopped = true;
			clearInterval(timer);
		};
	});
</script>

{#if downloading > 0}
	<span class="badge badge-sm font-semibold badge-success">
		<Download size={12} class="animate-pulse" />
		{downloading}
	</span>
{/if}
