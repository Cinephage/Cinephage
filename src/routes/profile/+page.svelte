<script lang="ts">
	import { withBase } from '#lib/paths.js';
	import { resolvePath } from '#lib/utils/routing.js';
	import * as m from '#lib/paraglide/messages.js';
	import { browser } from '$app/env';
	import { onMount } from 'svelte';
	import {
		User,
		Tv,
		Unlink,
		KeyRound,
		Check,
		Eye,
		EyeOff,
		Monitor,
		Smartphone,
		Tablet,
		Loader2,
		LogOut,
		Pencil,
		ShieldCheck,
		Globe,
		Palette,
		Camera,
		X,
		Trash2,
		AtSign
	} from '@lucide/svelte';
	import { authClient } from '#lib/auth/client.js';
	import { runPlexPopupFlow, type PlexPinStart } from '#lib/auth/plex-popup.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import { ApiError, apiGet, apiPost, apiPatch, apiPut, apiDelete } from '#lib/api/client.js';
	import { getRequestCounts, type RequestCountResponse } from '#lib/api/requests.js';
	import QuotaSummary from '#lib/components/requests/QuotaSummary.svelte';
	import PersonalNotifications from '#lib/components/notifications/PersonalNotifications.svelte';
	import Watchlists from '#lib/components/watchlists/Watchlists.svelte';
	import TwoFactorSection from '#lib/components/auth/TwoFactorSection.svelte';
	import { goto, refreshAll } from '$app/navigation';
	import { AUTH_BASE_PATH } from '#lib/auth/config.js';
	import { formatDisplayDate } from '#lib/utils/format.js';
	import { SettingsPage, SettingsSection } from '#lib/components/ui/settings/index.js';
	import { LanguageSelector, ThemeSelector, UserAvatar } from '#lib/components/ui/index.js';
	import { ConfirmationModal } from '#lib/components/ui/modal/index.js';

	type OwnDevice = {
		id: string;
		name: string;
		type: string;
		platform: string | null;
		appVersion: string | null;
		lastSeenAt: string;
		online: boolean;
		current: boolean;
	};

	let { data } = $props();

	// Request quota cards (viewers; admins are exempt and see no cards).
	let requestCounts = $state<RequestCountResponse | null>(null);
	$effect(() => {
		if (!browser || data.user?.role === 'admin') return;

		void getRequestCounts()
			.then((counts) => (requestCounts = counts))
			.catch(() => undefined);
	});

	const displayName = $derived(
		data.user?.displayUsername || data.user?.name || data.user?.username
	);
	const memberSince = $derived(
		data.user?.createdAt ? formatDisplayDate(data.user.createdAt) : null
	);

	// =====================
	// Display name
	// =====================
	let editingName = $state(false);
	let nameDraft = $state('');
	let savingName = $state(false);

	function startEditName() {
		nameDraft = data.user?.displayUsername || data.user?.name || '';
		editingName = true;
	}

	async function saveName() {
		savingName = true;
		try {
			const result = await authClient.updateUser({ displayUsername: nameDraft.trim() });
			if (result.error) {
				toasts.error(result.error.message || m.profile_nameSaveFailed());
				return;
			}
			editingName = false;
			toasts.success(m.profile_nameSaved());
			await refreshAll();
		} finally {
			savingName = false;
		}
	}

	// =====================
	// Sidebar username visibility
	// =====================
	let sidebarShowUsername = $state(true);

	$effect(() => {
		sidebarShowUsername = data.user?.sidebarShowUsername ?? true;
	});

	async function toggleSidebarShowUsername(next: boolean) {
		const previous = sidebarShowUsername;
		sidebarShowUsername = next;
		try {
			await apiPut('/api/user/preferences/sidebarShowUsername', { value: next });
			await refreshAll();
		} catch {
			sidebarShowUsername = previous;
			toasts.error(m.users_actionFailed());
		}
	}

	// =====================
	// Avatar upload
	// =====================
	let avatarInput = $state<HTMLInputElement | null>(null);
	let uploadingAvatar = $state(false);

	function triggerAvatarUpload() {
		avatarInput?.click();
	}

	async function handleAvatarChange(e: Event) {
		const input = e.currentTarget as HTMLInputElement;
		const file = input.files?.[0];
		if (!file) return;

		uploadingAvatar = true;
		try {
			const formData = new FormData();
			formData.append('avatar', file);
			const res = await fetch(withBase('/api/user/avatar'), { method: 'POST', body: formData });
			const result = await res.json();
			if (!res.ok || !result.success) {
				toasts.error(result.error || m.profile_avatarUploadFailed());
				return;
			}
			await refreshAll();
		} catch {
			toasts.error(m.profile_avatarUploadFailed());
		} finally {
			uploadingAvatar = false;
			input.value = '';
		}
	}

	async function removeAvatar() {
		uploadingAvatar = true;
		try {
			const res = await fetch(withBase('/api/user/avatar'), { method: 'DELETE' });
			const result = await res.json();
			if (!res.ok || !result.success) {
				toasts.error(result.error || m.profile_avatarRemoveFailed());
				return;
			}
			await refreshAll();
		} catch {
			toasts.error(m.profile_avatarRemoveFailed());
		} finally {
			uploadingAvatar = false;
		}
	}

	// =====================
	// Change password
	// =====================
	let currentPassword = $state('');
	let newPassword = $state('');
	let confirmPassword = $state('');
	let showPasswords = $state(false);
	let saving = $state(false);
	let saved = $state(false);

	const passwordsValid = $derived(currentPassword.length >= 8 && newPassword.length >= 8);
	const passwordsMatch = $derived(newPassword === confirmPassword);

	async function changePassword() {
		if (saving || !passwordsValid || !passwordsMatch) return;
		saving = true;
		saved = false;
		try {
			const result = await authClient.changePassword({
				currentPassword,
				newPassword,
				revokeOtherSessions: true
			});
			if (result.error) {
				toasts.error(result.error.message || m.login_invalidCredentials());
				return;
			}
			currentPassword = '';
			newPassword = '';
			confirmPassword = '';
			saved = true;
			toasts.success(m.profile_passwordUpdated());
			await refreshDevices();
		} catch (error) {
			toasts.error(error instanceof Error ? error.message : m.common_failedToSave());
		} finally {
			saving = false;
		}
	}

	// =====================
	// Devices
	// =====================
	let devices = $state<OwnDevice[]>([]);
	let devicesLoading = $state(false);
	let renamingDeviceId = $state<string | null>(null);
	let renameDraft = $state('');
	let savingDeviceRename = $state(false);
	let signingOutDeviceId = $state<string | null>(null);

	async function refreshDevices() {
		if (!browser) return;
		devicesLoading = true;
		try {
			const response = await apiGet<{ devices: OwnDevice[] }>('/api/devices');
			devices = response.devices ?? [];
		} catch {
			// The section simply stays empty; nothing here is critical.
			devices = [];
		} finally {
			devicesLoading = false;
		}
	}

	$effect(() => {
		void refreshDevices();
	});

	function deviceTypeLabel(type: string): string {
		if (type === 'tv') return m.profile_devicesTypeTv();
		if (type === 'phone') return m.profile_devicesTypePhone();
		if (type === 'tablet') return m.profile_devicesTypeTablet();
		return m.profile_devicesTypeWeb();
	}

	function startRename(device: OwnDevice) {
		renamingDeviceId = device.id;
		renameDraft = device.name;
	}

	function cancelRename() {
		renamingDeviceId = null;
		renameDraft = '';
	}

	async function saveDeviceRename(device: OwnDevice) {
		const name = renameDraft.trim();
		if (!name || savingDeviceRename) return;
		savingDeviceRename = true;
		try {
			await apiPatch(`/api/devices/${device.id}`, { name });
			toasts.success(m.profile_devicesRenamed());
			renamingDeviceId = null;
			await refreshDevices();
		} catch (error) {
			toasts.error(error instanceof Error ? error.message : m.profile_devicesRenameFailed());
		} finally {
			savingDeviceRename = false;
		}
	}

	async function signOutDevice(device: OwnDevice) {
		signingOutDeviceId = device.id;
		try {
			await apiPost(`/api/devices/${device.id}/sign-out`, {});
			toasts.success(m.profile_devicesSignedOut());
			await refreshDevices();
		} catch (error) {
			toasts.error(error instanceof Error ? error.message : m.profile_devicesSignOutFailed());
		} finally {
			signingOutDeviceId = null;
		}
	}

	// =====================
	// Media server linking
	// =====================
	type MediaServerLink = {
		serverId: string;
		serverName: string;
		serverType: string;
		serverUserId: string;
		serverUsername: string;
		linkedAt: string | null;
	};

	type LinkableServerInfo = {
		id: string;
		name: string;
		quickConnectEnabled: boolean;
	};

	let mediaLinks = $state<MediaServerLink[]>([]);
	let linkableServers = $state<LinkableServerInfo[]>([]);
	let linkServerId = $state('');
	let pairingCode = $state('');
	let pairingActive = $state(false);
	let pairingExpired = $state(false);
	let pairingTimer: ReturnType<typeof setInterval> | null = null;
	let plexAvailable = $state(false);
	let plexLinking = $state(false);
	const hasPlexLink = $derived(mediaLinks.some((link) => link.serverType === 'plex'));
	const hasJellyfinLink = $derived(mediaLinks.some((link) => link.serverType === 'jellyfin'));

	type EmbyServerInfo = { id: string; name: string };
	let embyServers = $state<EmbyServerInfo[]>([]);
	let embyServerId = $state('');
	let embyUsername = $state('');
	let embyPassword = $state('');
	let embyLinking = $state(false);
	let embyFormOpen = $state(false);
	let embyShowPassword = $state(false);
	const hasEmbyLink = $derived(mediaLinks.some((link) => link.serverType === 'emby'));

	// =====================
	// Single sign-on link
	// =====================
	let ssoUnlinking = $state(false);

	// The callback redirects back here with ?oidc=linked or ?oidc_error=<code>.
	// Show the result once, then drop the query with a real (non-shallow)
	// navigation so the page data no longer carries it.
	onMount(() => {
		if (!data.ssoResult && !data.ssoError) return;
		if (data.ssoResult === 'linked') {
			toasts.success(m.profile_ssoLinked());
		} else if (data.ssoError) {
			toasts.error(ssoLinkErrorMessage(data.ssoError));
		}
		void goto(resolvePath('/profile'), { replace: true, reset: false });
	});

	function ssoLinkErrorMessage(code: string): string {
		switch (code) {
			case 'IDENTITY_NO_ACCESS':
				return m.login_oidcNoAccess();
			case 'IDENTITY_LINKED_ELSEWHERE':
				return m.profile_ssoLinkedElsewhere();
			case 'IDENTITY_ALREADY_LINKED':
				return m.profile_ssoAlreadyLinked();
			case 'IDENTITY_DENIED':
				return m.login_oidcDenied();
			case 'IDENTITY_EXPIRED':
				return m.login_oidcExpired();
			default:
				return m.profile_ssoLinkFailed();
		}
	}

	async function unlinkSso() {
		ssoUnlinking = true;
		try {
			await apiPost(`${AUTH_BASE_PATH}/oidc/unlink`, {});
			toasts.success(m.profile_ssoUnlinked());
			await refreshAll();
		} catch {
			toasts.error(m.profile_ssoUnlinkFailed());
		} finally {
			ssoUnlinking = false;
		}
	}

	async function refreshMediaLinks() {
		if (!browser) return;
		try {
			const response = await apiGet<{
				links: MediaServerLink[];
				servers: LinkableServerInfo[];
				plexAvailable?: boolean;
				embyServers?: EmbyServerInfo[];
			}>('/api/user/media-server/link');
			mediaLinks = response.links ?? [];
			linkableServers = response.servers ?? [];
			plexAvailable = response.plexAvailable === true;
			embyServers = response.embyServers ?? [];
			if (!linkServerId && linkableServers.length > 0) {
				linkServerId = linkableServers[0]!.id;
			}
			if (!embyServerId && embyServers.length > 0) {
				embyServerId = embyServers[0]!.id;
			}
		} catch {
			mediaLinks = [];
			linkableServers = [];
			plexAvailable = false;
			embyServers = [];
		}
	}

	$effect(() => {
		void refreshMediaLinks();
		return () => {
			if (pairingTimer) clearInterval(pairingTimer);
		};
	});

	function stopPolling() {
		if (pairingTimer) {
			clearInterval(pairingTimer);
			pairingTimer = null;
		}
	}

	async function startPairing() {
		if (!linkServerId || pairingActive) return;
		try {
			const response = await apiPost<{ code?: string }>('/api/user/media-server/link', {
				serverId: linkServerId
			});
			pairingCode = response.code ?? '';
			pairingActive = true;
			pairingExpired = false;
			stopPolling();
			pairingTimer = setInterval(() => void pollPairing(), 2500);
		} catch (error) {
			if (
				error instanceof ApiError &&
				(error.response as { outcome?: string } | undefined)?.outcome === 'quick-connect-disabled'
			) {
				toasts.error(m.link_quickConnectDisabled());
				return;
			}
			toasts.error(error instanceof Error ? error.message : m.link_failed());
		}
	}

	async function pollPairing() {
		if (!pairingActive) return;
		try {
			const response = await apiPut<{
				outcome: string;
				link?: MediaServerLink;
			}>('/api/user/media-server/link', { serverId: linkServerId });
			if (response.outcome === 'linked') {
				stopPolling();
				pairingActive = false;
				pairingCode = '';
				toasts.success(m.link_linkedSuccess({ username: response.link?.serverUsername ?? '' }));
				await refreshMediaLinks();
			} else if (response.outcome === 'expired' || response.outcome === 'no-pairing') {
				stopPolling();
				pairingActive = false;
				pairingCode = '';
				pairingExpired = true;
			}
		} catch {
			stopPolling();
			pairingActive = false;
			pairingCode = '';
		}
	}

	function cancelPairing() {
		stopPolling();
		pairingActive = false;
		pairingCode = '';
		pairingExpired = false;
	}

	// Called straight from the click: the popup must open before any await.
	async function linkPlex() {
		if (plexLinking) return;
		plexLinking = true;
		const PLEX_LINK_URL = '/api/user/media-server/plex-link';
		try {
			const result = await runPlexPopupFlow<MediaServerLink[]>({
				start: () => apiPost<PlexPinStart>(PLEX_LINK_URL),
				poll: async (handle) => {
					const step = await apiPut<{ outcome: string; links?: MediaServerLink[] }>(PLEX_LINK_URL, {
						handle
					});
					if (step.outcome === 'linked') return { status: 'done', value: step.links ?? [] };
					return { status: step.outcome === 'expired' ? 'expired' : 'pending' };
				}
			});
			switch (result.kind) {
				case 'done':
					toasts.success(m.link_linkedSuccess({ username: result.value[0]?.serverUsername ?? '' }));
					await refreshMediaLinks();
					break;
				case 'blocked':
					toasts.error(m.login_plexPopupBlocked());
					break;
				case 'expired':
					toasts.error(m.login_plexExpired());
					break;
			}
		} catch (error) {
			const body =
				error instanceof ApiError
					? (error.response as { outcome?: string; error?: string })
					: undefined;
			if (body?.outcome === 'no-access') {
				toasts.error(m.link_plexNoAccess());
			} else if (body?.outcome === 'conflict' && body.error) {
				toasts.error(body.error);
			} else {
				toasts.error(m.link_failed());
			}
		} finally {
			plexLinking = false;
		}
	}

	/** Emby has no Quick Connect, so linking verifies credentials directly. */
	async function linkEmby() {
		if (embyLinking || !embyServerId) return;
		embyLinking = true;
		try {
			const response = await apiPost<{ link?: MediaServerLink }>(
				'/api/user/media-server/emby-link',
				{ serverId: embyServerId, username: embyUsername, password: embyPassword }
			);
			toasts.success(m.link_linkedSuccess({ username: response.link?.serverUsername ?? '' }));
			embyFormOpen = false;
			embyUsername = '';
			embyPassword = '';
			embyShowPassword = false;
			await refreshMediaLinks();
		} catch (error) {
			const body =
				error instanceof ApiError
					? (error.response as { outcome?: string; error?: string })
					: undefined;
			if (body?.outcome === 'invalid-credentials') {
				toasts.error(m.link_embyInvalidCredentials());
			} else if (body?.outcome === 'conflict' && body.error) {
				toasts.error(body.error);
			} else {
				toasts.error(m.link_failed());
			}
		} finally {
			embyLinking = false;
		}
	}

	async function unlinkServer(serverId: string) {
		try {
			await apiDelete(`/api/user/media-server/link?serverId=${encodeURIComponent(serverId)}`);
			toasts.success(m.link_unlinked());
			await refreshMediaLinks();
		} catch {
			toasts.error(m.link_failed());
		}
	}

	// =====================
	// Danger zone: delete account
	// =====================
	let deleteModalOpen = $state(false);
	let deletePassword = $state('');
	let deletingAccount = $state(false);

	function openDeleteModal() {
		deletePassword = '';
		deleteModalOpen = true;
	}

	function closeDeleteModal() {
		deleteModalOpen = false;
		deletePassword = '';
	}

	async function deleteAccount() {
		deletingAccount = true;
		try {
			// Plex-only accounts have no password: better-auth then requires a
			// fresh session instead (a Plex sign-in within the last day).
			const result = await authClient.deleteUser(
				data.hasPassword ? { password: deletePassword } : {}
			);
			if (result.error) {
				toasts.error(result.error.message || m.users_actionFailed());
				return;
			}
			toasts.success(m.profile_deleteAccountSuccess());
			closeDeleteModal();
			await goto(resolvePath('/login'));
		} finally {
			deletingAccount = false;
		}
	}
</script>

<svelte:head>
	<title>{m.profile_pageTitle()}</title>
</svelte:head>

<SettingsPage title={m.profile_title()} subtitle={m.profile_subtitle()} showNotificationBell>
	<!-- Request quota -->
	{#if requestCounts}
		<SettingsSection
			title={m.requests_profileQuotaTitle()}
			description={m.requests_profileQuotaDescription()}
		>
			<div class="grid gap-2 sm:grid-cols-2">
				<QuotaSummary quota={requestCounts.quota.movie} type="movie" />
				<QuotaSummary quota={requestCounts.quota.tv} type="tv" />
				<QuotaSummary quota={requestCounts.quota.music} type="music" />
			</div>
		</SettingsSection>
	{/if}

	<!-- Identity -->
	<SettingsSection title={m.profile_accountSecurity()}>
		<div class="flex flex-col gap-4 sm:flex-row sm:items-center">
			<div class="group relative shrink-0 self-start">
				<UserAvatar
					name={displayName || '?'}
					src={(data.user?.image && withBase(data.user?.image)) ??
						(data.user?.mediaServerId
							? withBase(`/api/user/media-server/avatar/${data.user.mediaServerId}`)
							: null)}
					size="lg"
				/>
				<input
					bind:this={avatarInput}
					type="file"
					accept="image/png,image/jpeg,image/webp"
					class="hidden"
					onchange={handleAvatarChange}
				/>
				<button
					class="btn absolute -right-1 -bottom-1 btn-circle bg-base-100 btn-ghost btn-xs"
					aria-label={m.action_upload()}
					disabled={uploadingAvatar}
					onclick={triggerAvatarUpload}
				>
					{#if uploadingAvatar}
						<Loader2 class="h-3.5 w-3.5 animate-spin" />
					{:else}
						<Camera class="h-3.5 w-3.5" />
					{/if}
				</button>
				{#if data.user?.image}
					<button
						class="btn absolute -top-1 -right-1 btn-circle bg-base-100 btn-ghost text-error btn-xs"
						aria-label={m.action_delete()}
						disabled={uploadingAvatar}
						onclick={removeAvatar}
					>
						<X class="h-3 w-3" />
					</button>
				{/if}
			</div>
			<div class="min-w-0 flex-1">
				{#if editingName}
					<div class="flex max-w-md items-center gap-2">
						<input
							type="text"
							class="input-bordered input w-full input-sm"
							bind:value={nameDraft}
							maxlength={64}
						/>
						<button
							class="btn btn-primary btn-sm"
							disabled={savingName || nameDraft.trim().length === 0}
							onclick={saveName}
						>
							{#if savingName}
								<Loader2 class="h-4 w-4 animate-spin" />
							{:else}
								<Check class="h-4 w-4" />
							{/if}
							{m.action_save()}
						</button>

						<button class="btn btn-ghost btn-sm" onclick={() => (editingName = false)}>
							{m.action_cancel()}
						</button>
					</div>
				{:else}
					<div class="flex items-center gap-2">
						<h3 class="truncate text-lg font-medium">{displayName}</h3>
						<button
							class="btn btn-ghost btn-xs"
							aria-label={m.profile_editName()}
							onclick={startEditName}
						>
							<Pencil class="h-3.5 w-3.5" />
						</button>
					</div>
				{/if}
				<div class="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-base-content/60">
					{#if data.user?.username}
						<span>@{data.user.username}</span>
					{/if}
					{#if data.user?.role === 'admin'}
						<span class="badge gap-1 badge-xs badge-primary">
							<ShieldCheck class="h-3 w-3" />
							{m.users_roleAdmin()}
						</span>
					{:else}
						<span class="badge gap-1 badge-ghost badge-xs">
							<User class="h-3 w-3" />
							{m.users_roleUser()}
						</span>
					{/if}
				</div>
			</div>
			<dl class="grid w-full grid-cols-1 gap-x-6 gap-y-2 text-sm sm:w-auto sm:min-w-72">
				<div class="flex items-center gap-2">
					<dt class="w-28 shrink-0 text-base-content/60">{m.users_columnEmail()}</dt>
					<dd class="min-w-0 truncate">{data.user?.email}</dd>
				</div>
				{#if memberSince}
					<div class="flex items-center gap-2">
						<dt class="w-28 shrink-0 text-base-content/60">{m.profile_memberSince()}</dt>
						<dd>{memberSince}</dd>
					</div>
				{/if}
			</dl>
		</div>
	</SettingsSection>

	<!-- Preferences -->
	<SettingsSection
		title={m.profile_preferencesTitle()}
		description={m.profile_preferencesDescription()}
	>
		<div class="flex flex-wrap items-center justify-between gap-3">
			<div class="flex items-center gap-2 text-sm">
				<Globe class="h-4 w-4 text-base-content/60" />
				{m.profile_interfaceLanguage()}
			</div>
			<LanguageSelector class="dropdown-end dropdown-top" showLabel={false} />
		</div>
		<div class="mt-3 flex flex-wrap items-center justify-between gap-3">
			<div class="flex items-center gap-2 text-sm">
				<Palette class="h-4 w-4 text-base-content/60" />
				{m.ui_themeLabel()}
			</div>
			<ThemeSelector class="dropdown-end dropdown-top" showLabel={false} />
		</div>
		<div class="mt-3 flex flex-wrap items-center justify-between gap-3">
			<div class="flex items-center gap-2 text-sm">
				<AtSign class="h-4 w-4 text-base-content/60" />
				{m.profile_sidebarShowUsername()}
			</div>
			<input
				type="checkbox"
				class="toggle toggle-primary toggle-sm"
				checked={sidebarShowUsername}
				onchange={(e) => toggleSidebarShowUsername(e.currentTarget.checked)}
			/>
		</div>
	</SettingsSection>

	<!-- Media server -->
	<SettingsSection title={m.link_sectionTitle()} description={m.link_sectionDescription()}>
		{#if mediaLinks.length > 0}
			<ul class="divide-y divide-base-content/10">
				{#each mediaLinks as mediaLink (mediaLink.serverId)}
					<li class="flex flex-wrap items-center gap-3 py-3 first:pt-0 last:pb-0">
						<Tv class="h-5 w-5 shrink-0 text-base-content/60" />
						<div class="min-w-0 flex-1">
							<div class="flex flex-wrap items-center gap-2">
								<span class="text-sm font-medium">{mediaLink.serverUsername}</span>
								<span class="badge badge-ghost badge-xs">{mediaLink.serverName}</span>
							</div>
							{#if mediaLink.linkedAt}
								<div class="mt-0.5 text-xs text-base-content/60">
									{m.link_linkedSince({ date: formatDisplayDate(mediaLink.linkedAt) })}
								</div>
							{/if}
						</div>
						<button
							class="btn btn-ghost text-error btn-xs"
							disabled={!data.hasPassword && mediaLinks.length === 1}
							title={!data.hasPassword && mediaLinks.length === 1
								? m.link_unlinkOnlySignIn()
								: undefined}
							onclick={() => unlinkServer(mediaLink.serverId)}
						>
							<Unlink class="h-3.5 w-3.5" />
							{m.link_unlinkAction()}
						</button>
					</li>
				{/each}
			</ul>
		{/if}
		{#if linkableServers.length > 0 && !hasJellyfinLink}
			<div class={mediaLinks.length > 0 ? 'mt-4 border-t border-base-content/10 pt-4' : ''}>
				{#if pairingActive}
					<div class="flex flex-col items-center gap-3 py-4">
						<div class="font-mono text-4xl font-bold tracking-[0.3em]">{pairingCode}</div>
						<p class="max-w-md text-center text-sm text-base-content/70">
							{m.link_pairingInstructions()}
						</p>
						<div class="flex items-center gap-2 text-xs text-base-content/60">
							<Loader2 class="h-3.5 w-3.5 animate-spin" />
							{m.link_pairingWaiting()}
						</div>
						<button class="btn btn-ghost btn-sm" onclick={cancelPairing}>
							{m.action_cancel()}
						</button>
					</div>
				{:else}
					<div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
						{#if pairingExpired}
							<p class="text-sm text-warning">{m.link_pairingExpired()}</p>
						{:else}
							<p class="text-sm text-base-content/60">{m.link_jellyfinDescription()}</p>
						{/if}
						<div class="flex items-center gap-2">
							{#if linkableServers.length > 1}
								<select class="select-bordered select select-sm" bind:value={linkServerId}>
									{#each linkableServers as server (server.id)}
										<option value={server.id}>{server.name}</option>
									{/each}
								</select>
							{/if}
							<button class="btn btn-outline btn-sm" onclick={startPairing}>
								<Tv class="h-4 w-4" />
								{m.link_jellyfinConnect()}
							</button>
						</div>
					</div>
				{/if}
			</div>
		{/if}
		{#if mediaLinks.length === 0 && linkableServers.length === 0 && !plexAvailable && embyServers.length === 0}
			<p class="text-sm text-base-content/60">{m.link_noServers()}</p>
		{/if}
		{#if plexAvailable && !hasPlexLink && !pairingActive}
			<div
				class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between {mediaLinks.length >
					0 || linkableServers.length > 0
					? 'mt-4 border-t border-base-content/10 pt-4'
					: ''}"
			>
				<p class="text-sm text-base-content/60">{m.link_plexDescription()}</p>
				<button class="btn btn-outline btn-sm" disabled={plexLinking} onclick={linkPlex}>
					{#if plexLinking}
						<Loader2 class="h-4 w-4 animate-spin" />
						{m.login_plexWaiting()}
					{:else}
						<Tv class="h-4 w-4" />
						{m.link_plexConnect()}
					{/if}
				</button>
			</div>
		{/if}
		{#if embyServers.length > 0 && !hasEmbyLink}
			<div
				class="{mediaLinks.length > 0 || linkableServers.length > 0 || plexAvailable
					? 'mt-4 border-t border-base-content/10 pt-4'
					: ''} flex flex-col gap-3"
			>
				<div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
					<p class="text-sm text-base-content/60">{m.link_embyDescription()}</p>
					<button class="btn btn-outline btn-sm" onclick={() => (embyFormOpen = !embyFormOpen)}>
						<Tv class="h-4 w-4" />
						{m.link_embyConnect()}
					</button>
				</div>
				{#if embyFormOpen}
					<form
						class="flex flex-col gap-2 rounded-box border border-base-content/10 p-3 sm:flex-row sm:items-center"
						onsubmit={(e) => {
							e.preventDefault();
							linkEmby();
						}}
					>
						{#if embyServers.length > 1}
							<select class="select-bordered select select-sm" bind:value={embyServerId}>
								{#each embyServers as server (server.id)}
									<option value={server.id}>{server.name}</option>
								{/each}
							</select>
						{/if}
						<input
							type="text"
							class="input-bordered input flex-1 input-sm"
							placeholder={m.link_embyUsernamePlaceholder()}
							bind:value={embyUsername}
							autocomplete="username"
							required
						/>
						<div class="relative flex-1">
							<input
								type={embyShowPassword ? 'text' : 'password'}
								class="input-bordered input w-full pr-10 input-sm"
								placeholder={m.link_embyPasswordPlaceholder()}
								bind:value={embyPassword}
								autocomplete="current-password"
								required
							/>
							<button
								type="button"
								class="btn absolute top-1/2 right-1 z-1 -translate-y-1/2 btn-ghost btn-xs"
								aria-label={embyShowPassword ? m.common_hidePassword() : m.common_showPassword()}
								aria-pressed={embyShowPassword}
								onclick={() => (embyShowPassword = !embyShowPassword)}
							>
								{#if embyShowPassword}
									<EyeOff class="h-4 w-4" />
								{:else}
									<Eye class="h-4 w-4" />
								{/if}
							</button>
						</div>
						<button
							type="submit"
							class="btn btn-primary btn-sm"
							disabled={embyLinking || !embyUsername || !embyPassword}
						>
							{#if embyLinking}
								<Loader2 class="h-4 w-4 animate-spin" />
							{:else}
								{m.link_embyConnect()}
							{/if}
						</button>
					</form>
				{/if}
			</div>
		{/if}
	</SettingsSection>

	<!-- Single sign-on -->
	{#if data.sso}
		<SettingsSection
			title={m.profile_ssoTitle()}
			description={data.sso.buttonLabel
				? m.profile_ssoDescription({ provider: data.sso.buttonLabel })
				: undefined}
		>
			<div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
				{#if data.sso.linked}
					<p class="flex items-center gap-2 text-sm">
						<Check class="h-4 w-4 text-success" />
						{m.profile_ssoLinkedState()}
					</p>
					<button
						class="btn btn-ghost text-error btn-xs"
						disabled={ssoUnlinking || !data.hasPassword}
						title={!data.hasPassword ? m.profile_ssoUnlinkNeedsPassword() : undefined}
						onclick={unlinkSso}
					>
						<Unlink class="h-3.5 w-3.5" />
						{m.link_unlinkAction()}
					</button>
				{:else}
					<p class="text-sm text-base-content/60">{m.profile_ssoNotLinked()}</p>
					{#if data.sso.available}
						<a
							class="btn btn-outline btn-sm"
							href="{AUTH_BASE_PATH}/oidc/authorize?mode=link"
							data-sveltekit-reload
						>
							<KeyRound class="h-4 w-4" />
							{m.profile_ssoLinkAction()}
						</a>
					{/if}
				{/if}
			</div>
		</SettingsSection>
	{/if}

	<Watchlists isAdmin={data.user?.role === 'admin'} />

	<PersonalNotifications />

	<!-- Password -->
	<SettingsSection
		title={m.profile_changePassword()}
		description={data.hasPassword
			? m.profile_changePasswordDescription()
			: m.profile_plexOnlyPasswordDescription()}
	>
		{#if !data.hasPassword}
			<p class="text-sm text-base-content/60">{m.profile_plexOnlyPasswordHint()}</p>
		{:else}
			<form
				class="max-w-md space-y-4"
				onsubmit={(e) => {
					e.preventDefault();
					changePassword();
				}}
			>
				<div class="form-control">
					<label class="label" for="current-password">
						<span class="label-text">{m.profile_currentPassword()}</span>
					</label>
					<div class="relative">
						<input
							id="current-password"
							type={showPasswords ? 'text' : 'password'}
							class="input-bordered input w-full pr-12"
							bind:value={currentPassword}
							required
							autocomplete="current-password"
						/>
						<button
							type="button"
							class="btn absolute top-1/2 right-2 z-1 -translate-y-1/2 btn-ghost btn-sm"
							aria-label={showPasswords ? m.common_hidePassword() : m.common_showPassword()}
							aria-pressed={showPasswords}
							onclick={() => (showPasswords = !showPasswords)}
						>
							{#if showPasswords}
								<EyeOff class="h-4 w-4" />
							{:else}
								<Eye class="h-4 w-4" />
							{/if}
						</button>
					</div>
				</div>

				<div class="form-control">
					<label class="label" for="new-password">
						<span class="label-text">{m.profile_newPassword()}</span>
					</label>
					<input
						id="new-password"
						type={showPasswords ? 'text' : 'password'}
						class="input-bordered input w-full"
						bind:value={newPassword}
						required
						minlength="8"
						autocomplete="new-password"
					/>
				</div>

				<div class="form-control">
					<label class="label" for="confirm-password">
						<span class="label-text">{m.profile_confirmPassword()}</span>
					</label>
					<input
						id="confirm-password"
						type={showPasswords ? 'text' : 'password'}
						class="input-bordered input w-full"
						bind:value={confirmPassword}
						required
						minlength="8"
						autocomplete="new-password"
					/>
					{#if confirmPassword && !passwordsMatch}
						<p class="mt-1 text-xs text-error">{m.profile_passwordMismatch()}</p>
					{/if}
				</div>

				<button
					type="submit"
					class="btn btn-primary"
					disabled={saving || !passwordsValid || !passwordsMatch}
				>
					{#if saving}
						<span class="loading loading-spinner"></span>
						{m.common_saving()}
					{:else if saved}
						<Check class="h-4 w-4" />
						{m.profile_passwordUpdated()}
					{:else}
						<KeyRound class="h-4 w-4" />
						{m.profile_changePassword()}
					{/if}
				</button>
			</form>
		{/if}
	</SettingsSection>

	<TwoFactorSection
		enabled={data.twoFactorEnabled}
		hasPassword={data.hasPassword}
		username={data.user?.username ?? ''}
		onChange={async () => {
			await refreshAll();
			await refreshDevices();
		}}
	/>

	<!-- Devices -->
	<SettingsSection title={m.profile_devicesTitle()} description={m.profile_devicesDescription()}>
		{#if devicesLoading}
			<div class="flex items-center gap-2 text-sm text-base-content/60">
				<Loader2 class="h-4 w-4 animate-spin" />
				{m.common_loading()}
			</div>
		{:else if devices.length === 0}
			<p class="text-sm text-base-content/60">{m.profile_devicesEmpty()}</p>
		{:else}
			<ul class="divide-y divide-base-content/10">
				{#each devices as ownDevice (ownDevice.id)}
					<li class="flex flex-wrap items-center gap-3 py-3 first:pt-0 last:pb-0">
						{#if ownDevice.type === 'tv'}
							<Tv class="h-5 w-5 shrink-0 text-base-content/60" />
						{:else if ownDevice.type === 'phone'}
							<Smartphone class="h-5 w-5 shrink-0 text-base-content/60" />
						{:else if ownDevice.type === 'tablet'}
							<Tablet class="h-5 w-5 shrink-0 text-base-content/60" />
						{:else}
							<Monitor class="h-5 w-5 shrink-0 text-base-content/60" />
						{/if}
						<div class="min-w-0 flex-1">
							{#if renamingDeviceId === ownDevice.id}
								<form
									class="flex flex-wrap items-center gap-2"
									onsubmit={(event) => {
										event.preventDefault();
										void saveDeviceRename(ownDevice);
									}}
								>
									<input
										class="input-bordered input w-48 max-w-full input-sm"
										maxlength="60"
										aria-label={m.profile_devicesNameLabel()}
										bind:value={renameDraft}
										disabled={savingDeviceRename}
									/>
									<button
										type="submit"
										class="btn btn-primary btn-xs"
										disabled={savingDeviceRename || !renameDraft.trim()}
									>
										{#if savingDeviceRename}
											<Loader2 class="h-3 w-3 animate-spin" />
										{:else}
											<Check class="h-3 w-3" />
										{/if}
										{m.action_save()}
									</button>
									<button
										type="button"
										class="btn btn-ghost btn-xs"
										onclick={cancelRename}
										disabled={savingDeviceRename}
									>
										<X class="h-3 w-3" />
										{m.action_cancel()}
									</button>
								</form>
							{:else}
								<div class="flex flex-wrap items-center gap-2">
									<span class="text-sm font-medium">{ownDevice.name}</span>
									<span class="text-xs text-base-content/60">
										{deviceTypeLabel(ownDevice.type)}
									</span>
									{#if ownDevice.current}
										<span class="badge badge-xs badge-primary">
											{m.profile_devicesThisDevice()}
										</span>
									{/if}
									<span class="inline-flex items-center gap-1 text-xs text-base-content/60">
										<span
											class="inline-block h-2 w-2 rounded-full {ownDevice.online
												? 'bg-success'
												: 'bg-base-content'}"
										></span>
										{ownDevice.online ? m.profile_devicesOnline() : m.profile_devicesOffline()}
									</span>
								</div>
								<div class="mt-0.5 text-xs text-base-content/60">
									{m.profile_devicesLastSeen({ date: formatDisplayDate(ownDevice.lastSeenAt) })}
								</div>
							{/if}
						</div>
						{#if renamingDeviceId !== ownDevice.id}
							<div class="flex items-center gap-1">
								<button class="btn btn-ghost btn-xs" onclick={() => startRename(ownDevice)}>
									<Pencil class="h-3.5 w-3.5" />
									{m.profile_devicesRename()}
								</button>
								{#if !ownDevice.current}
									<button
										class="btn btn-ghost text-error btn-xs"
										disabled={signingOutDeviceId === ownDevice.id}
										onclick={() => signOutDevice(ownDevice)}
									>
										{#if signingOutDeviceId === ownDevice.id}
											<Loader2 class="h-3.5 w-3.5 animate-spin" />
										{:else}
											<LogOut class="h-3.5 w-3.5" />
										{/if}
										{m.profile_devicesSignOut()}
									</button>
								{/if}
							</div>
						{/if}
					</li>
				{/each}
			</ul>
		{/if}
	</SettingsSection>

	<!-- Danger zone: hidden when user is the sole admin -->
	{#if !data.isOnlyAdmin}
		<SettingsSection
			title={m.profile_dangerZoneTitle()}
			description={m.profile_dangerZoneDescription()}
		>
			<button class="btn gap-1.5 self-start btn-outline btn-error btn-sm" onclick={openDeleteModal}>
				<Trash2 class="h-4 w-4" />
				{m.profile_deleteAccount()}
			</button>
		</SettingsSection>
	{/if}
</SettingsPage>

<ConfirmationModal
	open={deleteModalOpen}
	title={m.profile_deleteAccountConfirmTitle()}
	message={m.profile_deleteAccountConfirmMessage()}
	confirmLabel={m.profile_deleteAccount()}
	confirmVariant="error"
	loading={deletingAccount}
	onConfirm={deleteAccount}
	onCancel={closeDeleteModal}
>
	{#if data.hasPassword}
		<div class="form-control mt-2">
			<label class="label" for="delete-account-password">
				<span class="label-text">{m.profile_currentPassword()}</span>
			</label>
			<input
				id="delete-account-password"
				type="password"
				class="input-bordered input w-full"
				bind:value={deletePassword}
				autocomplete="current-password"
			/>
		</div>
	{/if}
</ConfirmationModal>
