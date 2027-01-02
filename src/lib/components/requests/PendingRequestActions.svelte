<script lang="ts">
	/** An admin approves or declines an open request from the title's own page. */
	import { refreshAll } from '$app/navigation';
	import * as m from '#lib/paraglide/messages.js';
	import { approveRequest, declineRequest } from '#lib/api/requests.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import EditApproval from './EditApproval.svelte';
	import RequestStatusBadge from './RequestStatusBadge.svelte';

	let { requestId, video = false }: { requestId: string; video?: boolean } = $props();

	let declining = $state(false);
	let reason = $state('');
	let acting = $state(false);

	async function approve() {
		if (acting) return;
		acting = true;
		try {
			await approveRequest(requestId);
			toasts.success(m.requests_approved());
			await refreshAll();
		} catch (e) {
			toasts.error(e instanceof Error ? e.message : m.requests_errorGeneric());
		} finally {
			acting = false;
		}
	}

	async function decline() {
		if (acting || !reason.trim()) return;
		acting = true;
		try {
			await declineRequest(requestId, reason.trim());
			toasts.info(m.requests_declined());
			declining = false;
			reason = '';
			await refreshAll();
		} catch (e) {
			toasts.error(e instanceof Error ? e.message : m.requests_errorGeneric());
		} finally {
			acting = false;
		}
	}
</script>

<div
	class="mt-3 w-full rounded-xl border border-base-content/10 bg-base-content/3 px-3.5 py-2.5 text-sm"
>
	<div class="flex flex-wrap items-center gap-2">
		<RequestStatusBadge status="pending" size="xs" />
		<span class="text-base-content/70">{m.requests_adminPendingHint()}</span>
		<div class="ml-auto flex flex-wrap items-center gap-2">
			<button type="button" class="btn btn-primary btn-xs" disabled={acting} onclick={approve}>
				{m.requests_approve()}
			</button>
			{#if video}<EditApproval {requestId} disabled={acting} onDone={refreshAll} compact />{/if}
			<button
				type="button"
				class="btn btn-ghost text-error btn-xs"
				disabled={acting}
				onclick={() => (declining = !declining)}
			>
				{m.requests_decline()}
			</button>
		</div>
	</div>
	{#if declining}
		<div class="mt-2 flex flex-wrap items-center gap-2">
			<input
				type="text"
				class="input min-w-48 flex-1 input-sm"
				placeholder={m.requests_declineReasonHint()}
				bind:value={reason}
				maxlength={500}
			/>
			<button
				type="button"
				class="btn btn-error btn-xs"
				disabled={acting || reason.trim().length === 0}
				onclick={decline}
			>
				{m.requests_declineTitle()}
			</button>
		</div>
	{/if}
</div>
