<script lang="ts">
	import { onMount } from 'svelte';
	import { Link2, Loader2, RefreshCw, Trash2 } from '@lucide/svelte';
	import * as m from '#lib/paraglide/messages.js';
	import { SettingsSection } from '#lib/components/ui/settings/index.js';
	import { ConfirmationModal } from '#lib/components/ui/modal/index.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import { runPlexPopupFlow } from '#lib/auth/plex-popup.js';
	import { resolvePath } from '#lib/utils/routing.js';
	import { formatRelativeDate } from '#lib/utils/format-relative-date.js';
	import type {
		WatchlistAccount,
		WatchlistIssue,
		WatchlistOverview,
		WatchlistProviderId
	} from '#lib/shared/watchlists.js';
	import {
		getWatchlists,
		pollWatchlistLink,
		startWatchlistLink,
		syncWatchlist,
		unlinkWatchlist,
		updateWatchlist
	} from '#lib/api/watchlists.js';
	import TraktLinkModal from './TraktLinkModal.svelte';

	let { isAdmin }: { isAdmin: boolean } = $props();

	const NAMES: Record<WatchlistProviderId, string> = { trakt: 'Trakt', plex: 'Plex' };
	const ISSUES: Record<WatchlistIssue, () => string> = {
		auth: m.watchlists_issueAuth,
		setup: m.watchlists_issueSetup,
		quota: m.watchlists_issueQuota,
		requests_off: m.watchlists_issueRequestsOff,
		unavailable: m.watchlists_issueUnavailable
	};

	let overview = $state<WatchlistOverview | null>(null);
	let busyId = $state<string | null>(null);
	let plexLinking = $state(false);
	let traktOpen = $state(false);
	let unlinkTarget = $state<WatchlistAccount | null>(null);

	const linkable = $derived(
		(overview?.available ?? []).filter(
			(provider) => !overview?.accounts.some((account) => account.provider === provider)
		)
	);

	onMount(() => void load());

	async function load() {
		try {
			overview = await getWatchlists();
		} catch (error) {
			showError(error);
		}
	}

	function showError(error: unknown) {
		toasts.error(error instanceof Error ? error.message : String(error));
	}

	/** Called straight from the click: the Plex popup must open before any await. */
	async function link(provider: WatchlistProviderId) {
		if (provider === 'trakt') {
			traktOpen = true;
			return;
		}
		if (plexLinking) return;
		plexLinking = true;
		try {
			const result = await runPlexPopupFlow<true>({
				start: () => startWatchlistLink('plex'),
				poll: async (handle) => {
					const outcome = await pollWatchlistLink('plex', handle);
					return outcome === 'linked' ? { status: 'done', value: true } : { status: outcome };
				}
			});
			if (result.kind === 'done') await linked();
			else if (result.kind === 'blocked') toasts.error(m.login_plexPopupBlocked());
			else if (result.kind === 'expired') toasts.error(m.login_plexExpired());
		} catch (error) {
			showError(error);
		} finally {
			plexLinking = false;
		}
	}

	async function linked() {
		traktOpen = false;
		toasts.success(m.watchlists_linked());
		await load();
	}

	async function run(account: WatchlistAccount, action: () => Promise<unknown>) {
		busyId = account.id;
		try {
			await action();
		} catch (error) {
			showError(error);
		} finally {
			// A refused change has to show again as it is on the server.
			await load();
			busyId = null;
		}
	}

	const change = (account: WatchlistAccount, changes: Parameters<typeof updateWatchlist>[1]) =>
		run(account, () => updateWatchlist(account.id, changes));

	const sync = (account: WatchlistAccount) =>
		run(account, async () => {
			const { requested, issue } = await syncWatchlist(account.id);
			if (issue) toasts.warning(ISSUES[issue]());
			else toasts.success(m.watchlists_synced({ count: requested }));
		});

	const requestExisting = (account: WatchlistAccount) =>
		run(account, async () => {
			await updateWatchlist(account.id, { requestExisting: true });
			const { requested, issue } = await syncWatchlist(account.id);
			if (issue) toasts.warning(ISSUES[issue]());
			else toasts.success(m.watchlists_synced({ count: requested }));
		});

	const unlink = (account: WatchlistAccount) =>
		run(account, async () => {
			await unlinkWatchlist(account.id);
			unlinkTarget = null;
		});
</script>

<SettingsSection title={m.watchlists_title()} description={m.watchlists_description()}>
	{#snippet actions()}
		{#each linkable as provider (provider)}
			<button
				class="btn gap-1.5 btn-ghost btn-sm"
				disabled={provider === 'plex' && plexLinking}
				onclick={() => link(provider)}
			>
				{#if provider === 'plex' && plexLinking}
					<Loader2 class="h-4 w-4 animate-spin" />
				{:else}
					<Link2 class="h-4 w-4" />
				{/if}
				{m.watchlists_link({ name: NAMES[provider] })}
			</button>
		{/each}
	{/snippet}

	{#if !overview}
		<div class="flex items-center gap-2 text-sm text-base-content/60">
			<Loader2 class="h-4 w-4 animate-spin" />
			{m.common_loading()}
		</div>
	{:else}
		{#if overview.accounts.length === 0}
			<p class="text-sm text-base-content/60">{m.watchlists_empty()}</p>
		{:else}
			<ul class="divide-y divide-base-content/10">
				{#each overview.accounts as account (account.id)}
					{const busy = $derived(busyId === account.id)}
					<li class="flex flex-wrap items-start gap-3 py-3 first:pt-0 last:pb-0">
						<input
							type="checkbox"
							class="toggle mt-0.5 toggle-primary toggle-sm"
							checked={account.enabled}
							disabled={busy}
							aria-label={m.watchlists_follow({ name: NAMES[account.provider] })}
							onchange={() => change(account, { enabled: !account.enabled })}
						/>
						<div class="min-w-0 flex-1 space-y-1.5">
							<div class="flex flex-wrap items-center gap-x-2">
								<span class="text-sm font-medium">{NAMES[account.provider]}</span>
								{#if account.username}
									<span class="truncate text-sm text-base-content/50">{account.username}</span>
								{/if}
							</div>
							<div class="text-xs text-base-content/60">
								{account.lastSyncedAt
									? m.watchlists_status({
											when: formatRelativeDate(account.lastSyncedAt).display,
											count: account.requestedCount
										})
									: m.watchlists_neverSynced()}
							</div>
							{#if account.lastIssue}
								<div class="text-xs text-warning">
									{ISSUES[account.lastIssue]()}
									{#if account.lastIssue === 'auth'}
										<button
											class="link"
											disabled={plexLinking}
											onclick={() => link(account.provider)}
										>
											{m.watchlists_linkAgain()}
										</button>
									{/if}
								</div>
							{/if}
							<div class="flex flex-wrap gap-x-4 gap-y-1 text-sm">
								<label class="flex cursor-pointer items-center gap-2">
									<input
										type="checkbox"
										class="checkbox checkbox-sm"
										checked={account.requestMovies}
										disabled={busy}
										onchange={() => change(account, { requestMovies: !account.requestMovies })}
									/>
									{m.common_movies()}
								</label>
								<label class="flex cursor-pointer items-center gap-2">
									<input
										type="checkbox"
										class="checkbox checkbox-sm"
										checked={account.requestSeries}
										disabled={busy}
										onchange={() => change(account, { requestSeries: !account.requestSeries })}
									/>
									{m.common_tvShows()}
								</label>
							</div>
							{#if account.existingCount > 0}
								<div class="text-xs text-base-content/60">
									{m.watchlists_existing({ count: account.existingCount })}
									<button class="link" disabled={busy} onclick={() => requestExisting(account)}>
										{m.watchlists_requestExisting()}
									</button>
								</div>
							{/if}
						</div>
						<div class="flex gap-1">
							<button
								class="btn btn-ghost btn-xs"
								disabled={busy}
								aria-label={m.watchlists_syncNow()}
								title={m.watchlists_syncNow()}
								onclick={() => sync(account)}
							>
								<RefreshCw class="h-3.5 w-3.5 {busy ? 'animate-spin' : ''}" />
							</button>
							<button
								class="btn btn-ghost text-error btn-xs"
								disabled={busy}
								aria-label={m.watchlists_unlink()}
								title={m.watchlists_unlink()}
								onclick={() => (unlinkTarget = account)}
							>
								<Trash2 class="h-3.5 w-3.5" />
							</button>
						</div>
					</li>
				{/each}
			</ul>
		{/if}
		{#if isAdmin && !overview.available.includes('trakt')}
			<p class="mt-3 text-xs text-base-content/60">
				{m.watchlists_traktSetup()}
				<a class="link" href={resolvePath('/settings/system/metadata-providers')}>
					{m.nav_metadataProviders()}
				</a>
			</p>
		{/if}
	{/if}
</SettingsSection>

<TraktLinkModal open={traktOpen} onClose={() => (traktOpen = false)} onLinked={linked} />

<ConfirmationModal
	open={unlinkTarget !== null}
	title={m.watchlists_unlink()}
	message={m.watchlists_unlinkMessage({ name: unlinkTarget ? NAMES[unlinkTarget.provider] : '' })}
	confirmLabel={m.watchlists_unlink()}
	confirmVariant="error"
	loading={busyId !== null && busyId === unlinkTarget?.id}
	onConfirm={() => unlinkTarget && unlink(unlinkTarget)}
	onCancel={() => (unlinkTarget = null)}
/>
