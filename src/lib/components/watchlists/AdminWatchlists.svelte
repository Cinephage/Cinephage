<script lang="ts">
	import { Loader2 } from '@lucide/svelte';
	import * as m from '#lib/paraglide/messages.js';
	import { SettingsSection } from '#lib/components/ui/settings/index.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import { formatRelativeDate } from '#lib/utils/format-relative-date.js';
	import type {
		WatchlistAccount,
		WatchlistIssue,
		WatchlistProviderId
	} from '#lib/shared/watchlists.js';
	import { getUserWatchlists, updateUserWatchlist } from '#lib/api/watchlists.js';

	let { userId }: { userId: string } = $props();

	const NAMES: Record<WatchlistProviderId, string> = { trakt: 'Trakt', plex: 'Plex' };
	/** As on the profile page, except where that one speaks to the owner. */
	const ISSUES: Record<WatchlistIssue, () => string> = {
		auth: m.watchlists_issueAuth,
		setup: m.watchlists_adminIssueSetup,
		quota: m.watchlists_adminIssueQuota,
		requests_off: m.watchlists_adminIssueRequestsOff,
		unavailable: m.watchlists_issueUnavailable
	};

	let accounts = $state<WatchlistAccount[] | null>(null);
	let busyId = $state<string | null>(null);
	let loadError = $state<string | null>(null);

	$effect(() => {
		accounts = null;
		loadError = null;
		void load(userId);
	});

	async function load(of: string) {
		try {
			const response = await getUserWatchlists(of);
			// The page may show somebody else by now.
			if (of !== userId) return;
			accounts = response.accounts;
			loadError = null;
		} catch (error) {
			if (of !== userId) return;
			showError(error);
			loadError = error instanceof Error ? error.message : String(error);
		}
	}

	function showError(error: unknown) {
		toasts.error(error instanceof Error ? error.message : String(error));
	}

	/**
	 * The box keeps showing what the server has until it answers: a refused
	 * change would otherwise leave it flipped, as the state never changed.
	 */
	function flip(
		event: Event & { currentTarget: HTMLInputElement },
		account: WatchlistAccount,
		field: 'enabled' | 'requestMovies' | 'requestSeries'
	) {
		event.currentTarget.checked = account[field];
		void change(account, { [field]: !account[field] });
	}

	async function change(
		account: WatchlistAccount,
		changes: Parameters<typeof updateUserWatchlist>[2]
	) {
		busyId = account.id;
		try {
			await updateUserWatchlist(userId, account.id, changes);
		} catch (error) {
			showError(error);
		} finally {
			// A refused change has to show again as it is on the server.
			await load(userId);
			busyId = null;
		}
	}
</script>

<SettingsSection title={m.watchlists_title()} description={m.watchlists_adminDescription()}>
	{#if loadError}
		<div class="alert alert-error">
			<span>{loadError}</span>
			<button class="btn btn-sm" onclick={() => load(userId)}>{m.common_retry()}</button>
		</div>
	{/if}
	{#if !accounts}
		{#if !loadError}
			<div class="flex items-center gap-2 text-sm text-base-content/60">
				<Loader2 class="h-4 w-4 animate-spin" />
				{m.common_loading()}
			</div>
		{/if}
	{:else if accounts.length === 0}
		<p class="text-sm text-base-content/60">{m.watchlists_adminEmpty()}</p>
	{:else}
		<ul class="divide-y divide-base-content/10">
			{#each accounts as account (account.id)}
				<li class="flex flex-wrap items-start gap-3 py-3 first:pt-0 last:pb-0">
					<input
						type="checkbox"
						class="toggle mt-0.5 toggle-primary toggle-sm"
						checked={account.enabled}
						disabled={busyId !== null}
						aria-label={m.watchlists_follow({ name: NAMES[account.provider] })}
						onchange={(event) => flip(event, account, 'enabled')}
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
							<div class="text-xs text-warning">{ISSUES[account.lastIssue]()}</div>
						{/if}
						<div class="flex flex-wrap gap-x-4 gap-y-1 text-sm">
							<label class="flex cursor-pointer items-center gap-2">
								<input
									type="checkbox"
									class="checkbox checkbox-sm"
									checked={account.requestMovies}
									disabled={busyId !== null}
									onchange={(event) => flip(event, account, 'requestMovies')}
								/>
								{m.common_movies()}
							</label>
							<label class="flex cursor-pointer items-center gap-2">
								<input
									type="checkbox"
									class="checkbox checkbox-sm"
									checked={account.requestSeries}
									disabled={busyId !== null}
									onchange={(event) => flip(event, account, 'requestSeries')}
								/>
								{m.common_tvShows()}
							</label>
						</div>
					</div>
				</li>
			{/each}
		</ul>
	{/if}
</SettingsSection>
