<script lang="ts">
	import { browser } from '$app/env';
	import { beforeNavigate } from '$app/navigation';
	import { stripBase } from '#lib/paths.js';
	import { storeLibraryReturnTo } from '#lib/utils/libraryReturnNavigation.js';

	let { children }: { children: import('svelte').Snippet } = $props();

	beforeNavigate(({ from, to, shallow, type }) => {
		if (shallow && type === 'goto') return;
		if (!browser || !from || !to) return;

		const currentPath = stripBase(window.location.pathname);
		const currentSearch = window.location.search;
		const targetPath = `${stripBase(to.url.pathname)}${to.url.search}${to.url.hash}`;
		storeLibraryReturnTo(currentPath, currentSearch, targetPath);
	});
</script>

{@render children()}
