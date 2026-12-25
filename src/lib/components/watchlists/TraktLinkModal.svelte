<script lang="ts">
	import { onDestroy } from 'svelte';
	import { ExternalLink, Loader2 } from '@lucide/svelte';
	import * as m from '#lib/paraglide/messages.js';
	import { ModalHeader, ModalWrapper } from '#lib/components/ui/modal/index.js';
	import {
		pollWatchlistLink,
		startWatchlistLink,
		type WatchlistLinkStart
	} from '#lib/api/watchlists.js';

	interface Props {
		open: boolean;
		onClose: () => void;
		onLinked: () => void;
	}

	let { open, onClose, onLinked }: Props = $props();

	let link = $state<WatchlistLinkStart | null>(null);
	let error = $state<string | null>(null);
	let timer: ReturnType<typeof setTimeout> | undefined;
	/** Answers of a dialog that was closed since are ignored. */
	let run = 0;

	$effect(() => {
		if (open) void start();
		else stop();
	});
	onDestroy(stop);

	function stop() {
		run += 1;
		clearTimeout(timer);
	}

	async function start() {
		stop();
		const current = run;
		link = null;
		error = null;
		try {
			const started = await startWatchlistLink('trakt');
			if (current !== run) return;
			link = started;
			schedule(started, current);
		} catch (e) {
			if (current === run) error = e instanceof Error ? e.message : String(e);
		}
	}

	function schedule(started: WatchlistLinkStart, current: number) {
		timer = setTimeout(() => void poll(started, current), started.pollSeconds * 1000);
	}

	async function poll(started: WatchlistLinkStart, current: number) {
		const outcome = await pollWatchlistLink('trakt', started.handle).catch(() => 'failed' as const);
		if (current !== run) return;
		if (outcome === 'linked') onLinked();
		else if (outcome === 'expired' || Date.now() > started.expiresAt) {
			error = m.watchlists_linkExpired();
		} else schedule(started, current);
	}
</script>

<ModalWrapper {open} {onClose} maxWidth="sm" labelledBy="trakt-link-title">
	<ModalHeader id="trakt-link-title" title={m.watchlists_linkTrakt()} {onClose} />
	<div class="space-y-4 p-4 text-center" aria-live="polite">
		{#if error}
			<p class="text-sm text-error">{error}</p>
			<button class="btn btn-primary btn-sm" onclick={start}>{m.watchlists_tryAgain()}</button>
		{:else if link}
			<p class="text-sm text-base-content/70">{m.watchlists_traktCodeHelp()}</p>
			<p class="font-mono text-3xl font-bold tracking-widest select-all">{link.userCode}</p>
			<a
				class="btn gap-1.5 btn-primary btn-sm"
				href={link.authUrl}
				target="_blank"
				rel="noopener noreferrer"
			>
				{m.watchlists_openTrakt()}
				<ExternalLink class="h-4 w-4" />
			</a>
			<p class="flex items-center justify-center gap-2 text-xs text-base-content/60">
				<Loader2 class="h-3.5 w-3.5 animate-spin" />
				{m.watchlists_waiting()}
			</p>
		{:else}
			<Loader2 class="mx-auto h-6 w-6 animate-spin text-base-content/60" />
		{/if}
	</div>
</ModalWrapper>
