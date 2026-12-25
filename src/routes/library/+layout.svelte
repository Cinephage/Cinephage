<script lang="ts">
	import { browser } from '$app/env';
	import { afterNavigate, beforeNavigate, replaceState } from '$app/navigation';
	import { page } from '$app/state';
	import { stripBase } from '#lib/paths.js';
	import {
		getMusicDetailOrigin,
		storeLibraryReturnTo
	} from '#lib/utils/libraryReturnNavigation.js';

	let { children }: { children: import('svelte').Snippet } = $props();

	beforeNavigate(({ from, to, shallow, type }) => {
		if (shallow && type === 'goto') return;
		if (!browser || !from || !to) return;

		const currentPath = stripBase(window.location.pathname);
		const currentSearch = window.location.search;
		const targetPath = `${stripBase(to.url.pathname)}${to.url.search}${to.url.hash}`;
		storeLibraryReturnTo(currentPath, currentSearch, targetPath);
	});

	// Kept on the history entry itself, so each step back still knows its own origin.
	// A popstate restores that state, so only forward navigations set it.
	afterNavigate(({ from, to, type }) => {
		if ((type !== 'link' && type !== 'goto') || !from || !to) return;
		const backTo = getMusicDetailOrigin(stripBase(from.url.pathname), stripBase(to.url.pathname));
		if (backTo) void replaceState(to.url, { ...page.state, backTo });
	});
</script>

{@render children()}
