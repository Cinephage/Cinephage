<script lang="ts">
	import { onMount } from 'svelte';
	import { Heart } from '@lucide/svelte';
	import * as m from '#lib/paraglide/messages.js';
	import {
		ensureLiked,
		isLiked,
		isLikePending,
		toggleLike,
		type LikeKind
	} from '#lib/stores/likes.svelte.js';

	interface Props {
		kind: LikeKind;
		id: string;
		class?: string;
	}

	let { kind, id, class: className = '' }: Props = $props();

	onMount(() => {
		void ensureLiked(kind);
	});

	const liked = $derived(isLiked(kind, id));
	const pending = $derived(isLikePending(kind, id));
</script>

<button
	type="button"
	class="btn btn-circle btn-ghost btn-xs {className}"
	aria-pressed={liked}
	aria-label={liked ? m.likes_unlike() : m.likes_like()}
	title={liked ? m.likes_unlike() : m.likes_like()}
	disabled={pending}
	onclick={(event) => {
		event.stopPropagation();
		void toggleLike(kind, id);
	}}
>
	<Heart class="h-4 w-4 {liked ? 'fill-error text-error' : 'text-base-content/45'}" />
</button>
