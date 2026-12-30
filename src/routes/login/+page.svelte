<script lang="ts">
	import { withBase } from '#lib/paths.js';
	import { resolvePath } from '#lib/utils/routing.js';
	import { goto } from '$app/navigation';
	import { untrack } from 'svelte';
	import { User, Lock, AlertCircle, Eye, EyeOff, KeyRound } from '@lucide/svelte';
	import { authClient } from '#lib/auth/client.js';
	import { AUTH_BASE_PATH } from '#lib/auth/config.js';
	import { runPlexPopupFlow, type PlexPinStart } from '#lib/auth/plex-popup.js';
	import { ensureVersionPrefix } from '#lib/version.js';
	import * as m from '#lib/paraglide/messages.js';
	import TwoFactorChallenge from '#lib/components/auth/TwoFactorChallenge.svelte';

	const GITHUB_URL = 'https://github.com/Cinephage/Cinephage';
	const DISCORD_URL = 'https://discord.gg/scGCBTSWEt';

	let { data } = $props();

	let username = $state('');
	let password = $state('');
	let rememberMe = $state(false);
	let isLoading = $state(false);
	/** The password was right, and the account also wants a code. */
	let needsCode = $state(false);
	// The callback's ?oidc_error is read once, on arrival.
	let error = $state(untrack(() => signInErrorMessage(data.oidcError, 'oidc')));
	let showPassword = $state(false);
	let plexLoading = $state(false);
	let jellyfin = $state<{
		handle: string;
		code: string;
		serverName: string;
		serverHost: string;
	} | null>(null);
	let jellyfinLoading = $state(false);
	let jellyfinPolling = $state(false);
	let embyFormOpen = $state(false);
	let embyUsername = $state('');
	let embyPassword = $state('');
	let embyLoading = $state(false);

	const oidcHref = $derived(
		withBase(`${AUTH_BASE_PATH}/oidc/authorize?rememberMe=${rememberMe ? '1' : '0'}`)
	);

	/**
	 * Shared IDENTITY_* codes, provider-specific wording. `?oidc_error=<code>`
	 * arrives from the SSO callback; the Plex flow carries the same codes as
	 * `error.code` in a JSON body.
	 */
	function signInErrorMessage(
		code: string | null,
		provider: 'oidc' | 'plex' | 'jellyfin' | 'emby'
	): string {
		if (!code) return '';
		const messages: Record<string, () => string> =
			provider === 'oidc'
				? {
						IDENTITY_NO_ACCESS: m.login_oidcNoAccess,
						IDENTITY_NOT_LINKED: m.login_oidcNotLinked,
						IDENTITY_LINK_REQUIRED: m.login_oidcLinkRequired,
						IDENTITY_ACCOUNT_UNAVAILABLE: m.login_oidcAccountUnavailable,
						IDENTITY_BANNED: m.login_oidcBanned,
						IDENTITY_EXPIRED: m.login_oidcExpired,
						IDENTITY_DENIED: m.login_oidcDenied
					}
				: provider === 'plex'
					? {
							IDENTITY_NO_ACCESS: m.login_plexNoAccess,
							IDENTITY_NOT_LINKED: m.login_plexNotLinked,
							IDENTITY_ACCOUNT_UNAVAILABLE: m.login_plexAccountUnavailable,
							IDENTITY_AMBIGUOUS: m.login_plexAmbiguous
						}
					: provider === 'jellyfin'
						? {
								IDENTITY_NO_ACCESS: m.login_jellyfinNoAccess,
								IDENTITY_NOT_LINKED: m.login_jellyfinNotLinked,
								IDENTITY_ACCOUNT_UNAVAILABLE: m.login_jellyfinNotLinked
							}
						: {
								IDENTITY_NO_ACCESS: m.login_embyIncorrectCredentials,
								IDENTITY_NOT_LINKED: m.login_embyNotLinked,
								IDENTITY_ACCOUNT_UNAVAILABLE: m.login_embyNotLinked
							};
		const fallback =
			provider === 'oidc'
				? m.login_oidcFailed
				: provider === 'plex'
					? m.login_plexFailed
					: provider === 'jellyfin'
						? m.login_jellyfinFailed
						: m.login_embyFailed;
		return (messages[code] ?? fallback)();
	}

	/** better-auth error body: { code, message }. */
	async function authPost<T>(path: string, body: unknown): Promise<T> {
		const response = await fetch(withBase(`${AUTH_BASE_PATH}${path}`), {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body),
			credentials: 'same-origin'
		});
		const payload = (await response.json().catch(() => ({}))) as T & {
			code?: string;
			message?: string;
		};
		if (!response.ok) {
			throw Object.assign(new Error(payload.message ?? ''), {
				status: response.status,
				code: payload.code
			});
		}
		return payload;
	}

	function plexErrorMessage(e: unknown): string {
		const { status, code } = (e ?? {}) as { status?: number; code?: string };
		if (status === 429) return m.login_rateLimited();
		if (code === 'IDENTITY_BANNED') return (e as Error).message || m.login_plexFailed();
		return signInErrorMessage(code ?? null, 'plex');
	}

	// Called straight from the click: the popup must open before any await.
	async function handlePlexSignIn() {
		error = '';
		plexLoading = true;
		try {
			const result = await runPlexPopupFlow<true>({
				start: () => authPost<PlexPinStart>('/plex/pin', {}),
				poll: async (handle) => {
					const step = await authPost<{ status: 'pending' | 'expired' | 'signed-in' }>(
						'/plex/sign-in',
						{ handle, rememberMe }
					);
					return step.status === 'signed-in'
						? { status: 'done', value: true }
						: { status: step.status };
				}
			});

			switch (result.kind) {
				case 'done':
					await goto(resolvePath('/'), { refreshAll: true });
					return;
				case 'blocked':
					error = m.login_plexPopupBlocked();
					return;
				case 'expired':
					error = m.login_plexExpired();
					return;
				case 'cancelled':
					return;
			}
		} catch (e) {
			error = plexErrorMessage(e);
		} finally {
			plexLoading = false;
		}
	}

	/** Quick Connect: show the code, then poll until Jellyfin approves it. */
	async function handleJellyfinSignIn() {
		error = '';
		jellyfinLoading = true;
		try {
			const start = await authPost<{
				handle: string;
				code: string;
				serverName: string;
				serverHost: string;
			}>('/jellyfin/quick-connect', {});
			jellyfin = start;
			void pollJellyfin(start.handle);
		} catch (e) {
			error = signInErrorMessage((e as { code?: string }).code ?? null, 'jellyfin');
		} finally {
			jellyfinLoading = false;
		}
	}

	async function pollJellyfin(handle: string) {
		jellyfinPolling = true;
		while (jellyfinPolling) {
			await new Promise((resolve) => setTimeout(resolve, 2000));
			if (!jellyfinPolling) return;
			try {
				const step = await authPost<{ status: 'pending' | 'expired' | 'signed-in' }>(
					'/jellyfin/sign-in',
					{ handle, rememberMe }
				);
				if (step.status === 'signed-in') {
					jellyfinPolling = false;
					jellyfin = null;
					await goto(resolvePath('/'), { refreshAll: true });
					return;
				}
				if (step.status === 'expired') {
					jellyfinPolling = false;
					jellyfin = null;
					error = m.login_quickConnectExpired();
					return;
				}
			} catch (e) {
				jellyfinPolling = false;
				jellyfin = null;
				error = signInErrorMessage((e as { code?: string }).code ?? null, 'jellyfin');
				return;
			}
		}
	}

	function cancelJellyfin() {
		jellyfinPolling = false;
		jellyfin = null;
	}

	/** Emby has no Quick Connect, so sign-in verifies credentials directly. */
	async function handleEmbySignIn() {
		error = '';
		embyLoading = true;
		try {
			const result = await authPost<{ status: 'signed-in' }>('/emby/sign-in', {
				username: embyUsername,
				password: embyPassword,
				rememberMe
			});
			if (result.status === 'signed-in') {
				await goto(resolvePath('/'), { refreshAll: true });
			}
		} catch (e) {
			error = signInErrorMessage((e as { code?: string }).code ?? null, 'emby');
		} finally {
			embyLoading = false;
		}
	}

	/**
	 * Refresh all server load data (root layout now carries user identity)
	 * before entering the app.
	 */
	async function enterApp() {
		await goto(resolvePath('/'), { refreshAll: true });
	}

	async function handleSubmit() {
		error = '';
		isLoading = true;

		try {
			const result = await authClient.signIn.username({
				username: username.toLowerCase(),
				password,
				rememberMe
			});

			if (result.error) {
				// A 429 here is the rate limiter (5 attempts / 15 min), not a bad
				// password, surfacing it as "Invalid username or password" hides
				// the actual cause and reads as if the correct password just
				// stopped working (GitHub issue #596).
				error =
					result.error.status === 429
						? m.login_rateLimited()
						: result.error.message || m.login_invalidCredentials();
				return;
			}

			if (result.data && 'twoFactorRedirect' in result.data) {
				password = '';
				needsCode = true;
				return;
			}

			await enterApp();
		} catch (e) {
			error = e instanceof Error ? e.message : m.login_unexpectedError();
		} finally {
			isLoading = false;
		}
	}
</script>

<svelte:head>
	<title>{m.login_pageTitle()}</title>
</svelte:head>

<div class="flex min-h-screen items-center justify-center bg-base-200 p-4">
	<div class="card w-full max-w-md bg-base-100 shadow-xl">
		<div class="card-body">
			<div class="mb-6 space-y-2 text-center">
				<img
					src={withBase('/logo.png')}
					alt="Cinephage"
					class="mx-auto h-20 w-20 rounded-2xl object-contain"
				/>
				<h1 class="text-3xl font-bold">{m.login_welcomeBack()}</h1>
				<p class="text-base-content/70">{m.login_subtitle()}</p>
			</div>

			{#if data.passwordWasReset && !error}
				<div class="mb-4 alert alert-success">
					<KeyRound class="h-5 w-5" />
					<span>{m.passwordReset_successMessage()}</span>
				</div>
			{/if}

			{#if error}
				<div class="mb-4 alert alert-error">
					<AlertCircle class="h-5 w-5" />
					<span>{error}</span>
				</div>
			{/if}

			{#if needsCode}
				<TwoFactorChallenge
					onVerified={enterApp}
					onRestart={(message = '') => {
						needsCode = false;
						error = message;
					}}
				/>
			{:else if data.showPasswordForm}
				<form
					onsubmit={(e) => {
						e.preventDefault();
						handleSubmit();
					}}
					class="space-y-4"
				>
					<!-- Username -->
					<div class="form-control">
						<label class="label">
							<span class="label-text flex items-center gap-2">
								<User class="h-4 w-4" />
								{m.login_usernameLabel()}
							</span>
						</label>
						<input
							type="text"
							class="input-bordered input w-full"
							placeholder={m.login_usernamePlaceholder()}
							bind:value={username}
							required
							autocomplete="username"
						/>
					</div>

					<!-- Password -->
					<div class="form-control">
						<label class="label">
							<span class="label-text flex items-center gap-2">
								<Lock class="h-4 w-4" />
								{m.login_passwordLabel()}
							</span>
						</label>
						<div class="relative">
							<input
								type={showPassword ? 'text' : 'password'}
								class="input-bordered input w-full pr-12"
								placeholder="••••••••"
								bind:value={password}
								required
								autocomplete="current-password"
							/>
							<button
								type="button"
								class="btn absolute top-1/2 right-2 z-1 -translate-y-1/2 btn-ghost btn-sm"
								aria-label={showPassword ? m.common_hidePassword() : m.common_showPassword()}
								aria-pressed={showPassword}
								onclick={() => (showPassword = !showPassword)}
							>
								{#if showPassword}
									<EyeOff class="h-4 w-4" />
								{:else}
									<Eye class="h-4 w-4" />
								{/if}
							</button>
						</div>
						{#if data.passwordResetAvailable}
							<div class="mt-1 text-right">
								<a href={withBase('/login/forgot')} class="link text-sm link-primary link-hover">
									{m.passwordReset_forgotLink()}
								</a>
							</div>
						{/if}
					</div>

					<!-- Remember Me -->
					<div class="form-control">
						<label class="label cursor-pointer justify-start gap-2">
							<input type="checkbox" class="checkbox checkbox-primary" bind:checked={rememberMe} />
							<span class="label-text">{m.login_rememberMe()}</span>
						</label>
					</div>

					<button
						type="submit"
						class="btn w-full btn-primary"
						disabled={isLoading || plexLoading || jellyfin !== null || !username || !password}
					>
						{#if isLoading}
							<span class="loading loading-spinner">&#8203;</span>
							{m.action_signingIn()}
						{:else}
							{m.action_signIn()}
						{/if}
					</button>
				</form>
			{/if}

			{#if !needsCode}
				{@render otherWays()}
			{/if}

			{#if jellyfin}
				<div class="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
					<div class="card w-full max-w-sm bg-base-100 shadow-xl">
						<div class="card-body items-center text-center">
							<h2 class="card-title">{m.login_quickConnectTitle()}</h2>
							<p class="text-sm text-base-content/70">
								{m.login_quickConnectInstructions({ server: jellyfin.serverName })}
							</p>
							<div
								class="my-2 rounded-box bg-base-200 px-6 py-4 font-mono text-3xl tracking-widest"
							>
								{jellyfin.code}
							</div>
							<a
								class="btn w-full btn-outline"
								href={`${jellyfin.serverHost}/web/index.html#/quickconnect`}
								target="_blank"
								rel="noopener noreferrer"
							>
								{m.login_quickConnectOpen()}
							</a>
							<p class="text-xs text-base-content/60">{m.login_quickConnectWaiting()}</p>
							<button type="button" class="btn btn-ghost btn-sm" onclick={cancelJellyfin}>
								{m.login_quickConnectCancel()}
							</button>
						</div>
					</div>
				</div>
			{/if}

			<div class="mt-6 flex items-center justify-center gap-4 text-xs text-base-content/60">
				<span>{ensureVersionPrefix(data.version)}</span>
				<a
					href={DISCORD_URL}
					target="_blank"
					rel="noopener noreferrer"
					class="flex items-center gap-1 transition-colors hover:text-base-content/70"
				>
					<svg
						xmlns="http://www.w3.org/2000/svg"
						class="h-3.5 w-3.5"
						viewBox="0 0 24 24"
						fill="currentColor"
					>
						<path
							d="M20.317 4.492c-1.53-.69-3.17-1.2-4.885-1.49a.075.075 0 0 0-.079.036c-.21.369-.444.85-.608 1.23a18.566 18.566 0 0 0-5.487 0 12.36 12.36 0 0 0-.617-1.23A.077.077 0 0 0 8.562 3c-1.714.29-3.354.8-4.885 1.491a.07.07 0 0 0-.032.027C.533 9.093-.32 13.555.099 17.961a.08.08 0 0 0 .031.055 20.03 20.03 0 0 0 5.993 2.98.078.078 0 0 0 .084-.026 13.83 13.83 0 0 0 1.226-1.963.074.074 0 0 0-.041-.104 13.175 13.175 0 0 1-1.872-.878.075.075 0 0 1-.008-.125c.126-.093.252-.19.372-.287a.075.075 0 0 1 .078-.01c3.927 1.764 8.18 1.764 12.061 0a.075.075 0 0 1 .079.009c.12.098.245.195.372.288a.075.075 0 0 1-.006.125c-.598.344-1.22.635-1.873.877a.075.075 0 0 0-.041.105c.36.687.772 1.341 1.225 1.962a.077.077 0 0 0 .084.028 19.963 19.963 0 0 0 6.002-2.981.076.076 0 0 0 .032-.054c.5-5.094-.838-9.52-3.549-13.442a.06.06 0 0 0-.031-.028z"
						/>
						<ellipse cx="8.5" cy="12.5" rx="1.5" ry="1.65" fill="var(--discord-eye, white)" />
						<ellipse cx="15.5" cy="12.5" rx="1.5" ry="1.65" fill="var(--discord-eye, white)" />
					</svg>
					Discord
				</a>
				<a
					href={GITHUB_URL}
					target="_blank"
					rel="noopener noreferrer"
					class="flex items-center gap-1 transition-colors hover:text-base-content/70"
				>
					<svg
						xmlns="http://www.w3.org/2000/svg"
						class="h-3.5 w-3.5"
						viewBox="0 0 24 24"
						fill="currentColor"
					>
						<path
							d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.531 1.032 1.531 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0 1 12 6.844a9.59 9.59 0 0 1 2.504.337c1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.02 10.02 0 0 0 22 12.017C22 6.484 17.522 2 12 2z"
						/>
					</svg>
					GitHub
				</a>
			</div>
		</div>
	</div>
</div>

{#snippet otherWays()}
	{#if data.showPasswordForm && (data.plexSignIn || data.oidc || data.jellyfinSignIn || data.embySignIn)}
		<div class="divider text-xs text-base-content/60">{m.login_or()}</div>
	{/if}

	{#if data.oidc}
		<a
			href={oidcHref}
			class={[
				`btn w-full btn-outline ${data.plexSignIn ? 'mb-2' : ''}`,
				{ 'btn-disabled': isLoading || plexLoading }
			]}
			data-sveltekit-reload
		>
			<KeyRound class="h-4 w-4" />
			{m.login_oidcSignIn({ provider: data.oidc.buttonLabel })}
		</a>
	{/if}

	{#if data.plexSignIn}
		<button
			type="button"
			class="btn w-full border-[#e5a00d] bg-[#e5a00d] text-black hover:border-[#cc8f0b] hover:bg-[#cc8f0b]"
			disabled={isLoading || plexLoading}
			onclick={handlePlexSignIn}
		>
			{#if plexLoading}
				<span class="loading loading-spinner">&#8203;</span>
				{m.login_plexWaiting()}
			{:else}
				{m.login_plexSignIn()}
			{/if}
		</button>
	{/if}

	{#if data.jellyfinSignIn}
		<button
			type="button"
			class="btn w-full btn-outline"
			disabled={isLoading || jellyfinLoading}
			onclick={handleJellyfinSignIn}
		>
			{#if jellyfinLoading}
				<span class="loading loading-spinner">&#8203;</span>
				{m.login_quickConnectWaiting()}
			{:else}
				<KeyRound class="h-4 w-4" />
				{m.login_jellyfinSignIn()}
			{/if}
		</button>
	{/if}

	{#if data.embySignIn}
		<button
			type="button"
			class="btn w-full btn-outline {data.jellyfinSignIn ? 'mt-2' : ''}"
			disabled={isLoading || embyLoading}
			onclick={() => (embyFormOpen = !embyFormOpen)}
		>
			<KeyRound class="h-4 w-4" />
			{m.login_embySignIn()}
		</button>
	{/if}

	{#if embyFormOpen}
		<form
			class="mt-2 space-y-2 rounded-box border border-base-content/10 p-3"
			onsubmit={(e) => {
				e.preventDefault();
				handleEmbySignIn();
			}}
		>
			<input
				type="text"
				class="input-bordered input w-full input-sm"
				placeholder={m.login_embyUsernamePlaceholder()}
				bind:value={embyUsername}
				autocomplete="username"
				required
			/>
			<input
				type="password"
				class="input-bordered input w-full input-sm"
				placeholder={m.login_embyPasswordPlaceholder()}
				bind:value={embyPassword}
				autocomplete="current-password"
				required
			/>
			<button
				type="submit"
				class="btn w-full btn-primary btn-sm"
				disabled={embyLoading || !embyUsername || !embyPassword}
			>
				{#if embyLoading}
					<span class="loading loading-spinner">&#8203;</span>
					{m.action_signingIn()}
				{:else}
					{m.login_embySignIn()}
				{/if}
			</button>
		</form>
	{/if}
{/snippet}
