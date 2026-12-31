<script lang="ts">
	import { CheckCircle2, ExternalLink, Loader2, Package } from '@lucide/svelte';
	import * as m from '#lib/paraglide/messages.js';
	import type { SetupStackProgram } from '#lib/setup/types.js';

	interface Props {
		program: SetupStackProgram;
		text: string;
		/** Extra line once it is connected. */
		connectedText?: string;
		/** Absent when the program cannot be connected without the user. */
		action?: string;
		busy: boolean;
		onConnect?: () => void;
	}

	let { program, text, connectedText, action, busy, onConnect }: Props = $props();

	// The program is on the machine that serves this page, on its own port.
	const href = $derived(
		program.webPort && typeof window !== 'undefined'
			? `http://${window.location.hostname}:${program.webPort}`
			: null
	);
</script>

<section class="space-y-3 rounded-lg border border-base-300 bg-base-200/50 p-4">
	<div class="flex items-start gap-3">
		{#if program.connected}
			<CheckCircle2 class="mt-0.5 h-5 w-5 shrink-0 text-success" />
		{:else}
			<Package class="mt-0.5 h-5 w-5 shrink-0 text-primary" />
		{/if}
		<div class="space-y-1">
			<h2 class="font-medium">
				{program.connected ? m.setupAssistant_connected({ name: program.name }) : program.name}
			</h2>
			{#if !program.connected}
				<p class="text-sm text-base-content/70">{text}</p>
			{:else if connectedText}
				<p class="text-sm text-base-content/70">{connectedText}</p>
			{/if}
		</div>
	</div>
	<div class="flex flex-wrap gap-2">
		{#if !program.connected && action}
			<button type="button" class="btn btn-primary" onclick={onConnect} disabled={busy}>
				{#if busy}
					<Loader2 class="h-4 w-4 animate-spin" />
				{/if}
				{action}
			</button>
		{/if}
		{#if href}
			<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- another program, on another port -->
			<a {href} target="_blank" rel="noopener noreferrer" class="btn btn-ghost">
				<ExternalLink class="h-4 w-4" />
				{m.setupAssistant_openProgram({ name: program.name })}
			</a>
		{/if}
	</div>
	{#if busy}
		<p class="text-sm text-base-content/70" role="status">{m.setupAssistant_connecting()}</p>
	{/if}
</section>
