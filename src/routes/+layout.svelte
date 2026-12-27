<script lang="ts">
	import { stripBase, withBase } from '#lib/paths.js';
	import './layout.css';
	import { browser } from '$app/env';
	import { goto, refreshAll } from '$app/navigation';
	import type { ReadonlyURL } from '$app/state';
	import { ThemeSelector, LanguageSelector, UserAvatar } from '#lib/components/ui/index.js';
	import { NotificationBell } from '#lib/components/requests/index.js';
	import ScrollToTopButton from '#lib/components/ui/ScrollToTopButton.svelte';
	import Toasts from '#lib/components/ui/Toasts.svelte';
	import { layoutState, type ScanProgressPayload } from '#lib/layout.svelte.js';
	import { notifications } from '#lib/stores/notifications.svelte.js';
	import * as m from '#lib/paraglide/messages.js';
	import { createSSE } from '#lib/sse/index.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import { theme } from '#lib/theme.svelte.js';

	import { page, navigating } from '$app/state';
	import { resolvePath } from '#lib/utils/routing.js';
	import { authClient } from '#lib/auth/client.js';
	import { getSystemStatus } from '#lib/api/settings.js';
	import { getQueueStats } from '#lib/api/downloads.js';
	import type { QueueStats } from '#lib/types/queue.js';
	import { PLACEHOLDER_PACKAGE_VERSION } from '#lib/version.js';
	import { BugReportModal } from '#lib/components/bugreport/index.js';
	import { bugReport } from '#lib/stores/bug-report.svelte.js';
	import GlobalSearchPalette from '#lib/components/search/GlobalSearchPalette.svelte';
	import {
		Search,
		Menu,
		Home,
		Clapperboard,
		Tv,
		EighthNotes,
		Settings,
		ChevronLeft,
		ChevronRight,
		ChevronDown,
		Compass,
		Library,
		User,
		List,
		Radio,
		Calendar,
		CircleDot,
		Activity,
		FileQuestion,
		LogOut,
		Server,
		Download,
		Wifi,
		WifiOff,
		Loader2,
		Puzzle,
		FolderCog,
		Ban,
		Users,
		Globe,
		Palette,
		Pin,
		Inbox,
		Bug
	} from '@lucide/svelte';
	import { SvelteSet } from 'svelte/reactivity';

	const GITHUB_URL = 'https://github.com/Cinephage/Cinephage';
	const DISCORD_URL = 'https://discord.gg/scGCBTSWEt';

	type MenuChildItem = {
		href: string;
		label: () => string;
		icon?: typeof Home;
		// Matches against the readonly page.url shape (SvelteKit 3).
		match?: (url: ReadonlyURL) => boolean;
		isSubtype?: boolean;
	};

	type NavBadge = { count: number; tone: 'error' | 'neutral' };

	type MenuItem = {
		href?: string;
		label: () => string;
		icon: typeof Home;
		children?: MenuChildItem[];
		badge?: () => NavBadge | null;
	};

	type LibraryNavItem = {
		id: string;
		slug: string;
		name: string;
		mediaSubType: string | null;
		isDefault: boolean;
	};

	let { children, data }: import('./$types').LayoutProps = $props();
	let isMobileDrawerOpen = $state(false);
	let isLoggingOut = $state(false);
	let expandedMenuSection = $state<string | null>(null);
	let pinnedMenuSections = $state<Set<string>>(new Set());

	const SIDEBAR_EXPANDED_STORAGE_KEY = 'cinephage.sidebar.expanded';
	const PINNED_SECTIONS_STORAGE_KEY = 'cinephage.sidebar.pinned';

	function usesFocusedLayout(pathname: string): boolean {
		return (
			pathname === '/setup' ||
			pathname.startsWith('/setup/') ||
			pathname === '/login' ||
			pathname.startsWith('/login/')
		);
	}

	function closeMobileDrawer(): void {
		isMobileDrawerOpen = false;
	}

	function buildNavHref(href: string): string {
		if (href === '/library/import' && stripBase(page.url.pathname) === '/library/import') {
			return resolvePath(`/library/import?newSession=${Date.now()}`);
		}
		return resolvePath(href);
	}

	function handleNavClick(event: MouseEvent, href: string): void {
		closeMobileDrawer();
		if (href === '/library/import' && stripBase(page.url.pathname) === '/library/import') {
			event.preventDefault();
			void goto(buildNavHref(href));
		}
	}

	function isChildActive(child: MenuChildItem): boolean {
		if (child.match) return child.match(page.url);
		const [childPath, childQuery] = child.href.split('?');
		if (stripBase(page.url.pathname) !== childPath) return false;
		if (!childQuery) return true;
		const queryParams = new URLSearchParams(childQuery);
		for (const [key, value] of queryParams) {
			if (page.url.searchParams.get(key) !== value) return false;
		}
		return true;
	}

	function isItemActive(item: MenuItem): boolean {
		if (item.children) {
			return item.children.some((child) => isChildActive(child));
		}
		if (!item.href) return false;
		if (item.href === '/') return stripBase(page.url.pathname) === '/';
		return (
			stripBase(page.url.pathname) === item.href ||
			stripBase(page.url.pathname).startsWith(`${item.href}/`)
		);
	}

	function getMenuSectionKey(item: MenuItem): string {
		return item.label();
	}

	function handleCollapsedParentClick(item: MenuItem): void {
		expandedMenuSection = getMenuSectionKey(item);
		layoutState.isSidebarExpanded = true;
	}

	function handleSubmenuToggle(item: MenuItem): void {
		const key = getMenuSectionKey(item);
		if (pinnedMenuSections.has(key)) {
			// Clicking a pinned section un-pins and collapses it
			togglePinnedSection(key);
			expandedMenuSection = null;
			return;
		}
		expandedMenuSection = expandedMenuSection === key ? null : key;
	}

	function togglePinnedSection(key: string): void {
		const next = new SvelteSet(pinnedMenuSections);
		if (next.has(key)) {
			next.delete(key);
		} else {
			next.add(key);
			// Ensure the section is visually open immediately
			expandedMenuSection = key;
		}
		pinnedMenuSections = next;
		if (browser) {
			try {
				localStorage.setItem(PINNED_SECTIONS_STORAGE_KEY, JSON.stringify([...next]));
			} catch {
				// storage unavailable (blocked cookies / ETP)
			}
		}
	}

	function openFooterDropdownOnExpand(type: 'language' | 'theme'): void {
		layoutState.isSidebarExpanded = true;
		const triggerId = type === 'language' ? 'sidebar-language-trigger' : 'sidebar-theme-trigger';
		const tryOpen = (attempt = 0) => {
			const trigger = document.getElementById(triggerId) as HTMLElement | null;
			if (!trigger) {
				if (attempt < 5) {
					setTimeout(() => tryOpen(attempt + 1), 40);
				}
				return;
			}
			trigger.focus();
			trigger.click();
		};
		setTimeout(() => tryOpen(), 60);
	}

	async function handleLogout(): Promise<void> {
		if (isLoggingOut) return;
		isLoggingOut = true;
		try {
			const { error } = await authClient.signOut();
			if (error) {
				// The auth client reports a refusal here instead of throwing. The
				// session is still open, so stay on the page and say why.
				toasts.error(error.message || m.action_logoutFailed());
				return;
			}
			// Drop all server-loaded state (the root layout carries user
			// identity) before leaving the app.
			await refreshAll();
			await goto(resolvePath('/login'));
		} catch {
			toasts.error(m.action_logoutFailed());
		} finally {
			isLoggingOut = false;
		}
	}

	// Menu items using translation functions. Viewer accounts see the shared
	// browsing surfaces only (Discover, Library, Calendar); everything
	// operational (dashboard, import, activity, Live TV, settings) is admin.
	const menuItems = $derived.by<MenuItem[]>(() => {
		const movieLibraries = data.libraryNav?.movieLibraries ?? [];
		const tvLibraries = data.libraryNav?.tvLibraries ?? [];
		const defaultMovieLibrary =
			movieLibraries.find((library: LibraryNavItem) => library.isDefault) ?? null;
		const defaultTvLibrary =
			tvLibraries.find((library: LibraryNavItem) => library.isDefault) ?? null;
		const movieSubLibraries = movieLibraries.filter(
			(library: LibraryNavItem) => !library.isDefault
		);
		const tvSubLibraries = tvLibraries.filter((library: LibraryNavItem) => !library.isDefault);
		const musicLibraries = data.libraryNav?.musicLibraries ?? [];
		const defaultMusicLibrary =
			musicLibraries.find((library: LibraryNavItem) => library.isDefault) ?? null;
		const musicSubLibraries = musicLibraries.filter(
			(library: LibraryNavItem) => !library.isDefault
		);
		const isAdmin = data.user?.role === 'admin';

		const libraryChildren: MenuChildItem[] = [
			{
				href: '/library/movies',
				label: m.nav_movies,
				icon: Clapperboard,
				match: (url: ReadonlyURL) => {
					if (url.pathname.startsWith('/library/movie/')) return true;
					if (url.pathname !== '/library/movies') return false;
					const currentLibrarySlug = url.searchParams.get('library')?.trim() ?? '';
					if (!currentLibrarySlug) return true;
					return (
						currentLibrarySlug === (defaultMovieLibrary?.slug ?? '') || currentLibrarySlug === 'all'
					);
				}
			},
			...movieSubLibraries.map((library: LibraryNavItem) => ({
				href: `/library/movies?library=${encodeURIComponent(library.slug)}`,
				label: () => library.name,
				isSubtype: true,
				match: (url: ReadonlyURL) =>
					stripBase(url.pathname) === '/library/movies' &&
					(url.searchParams.get('library')?.trim() ?? '') === library.slug
			})),
			{
				href: '/library/tv',
				label: m.nav_tvShows,
				icon: Tv,
				match: (url: ReadonlyURL) => {
					if (url.pathname.startsWith('/library/tv/')) return true;
					if (url.pathname !== '/library/tv') return false;
					const currentLibrarySlug = url.searchParams.get('library')?.trim() ?? '';
					if (!currentLibrarySlug) return true;
					return (
						currentLibrarySlug === (defaultTvLibrary?.slug ?? '') || currentLibrarySlug === 'all'
					);
				}
			},
			...tvSubLibraries.map((library: LibraryNavItem) => ({
				href: `/library/tv?library=${encodeURIComponent(library.slug)}`,
				label: () => library.name,
				isSubtype: true,
				match: (url: ReadonlyURL) =>
					stripBase(url.pathname) === '/library/tv' &&
					(url.searchParams.get('library')?.trim() ?? '') === library.slug
			})),
			{
				href: '/library/music',
				label: m.nav_music,
				icon: EighthNotes,
				match: (url: ReadonlyURL) => {
					const path = stripBase(url.pathname);
					if (!path.startsWith('/library/music')) return false;
					if (path !== '/library/music') return true;
					const currentLibrarySlug = url.searchParams.get('library')?.trim() ?? '';
					if (!currentLibrarySlug || currentLibrarySlug === 'all') return true;
					return currentLibrarySlug === (defaultMusicLibrary?.slug ?? '');
				}
			},
			...musicSubLibraries.map((library: LibraryNavItem) => ({
				href: `/library/music?library=${encodeURIComponent(library.slug)}`,
				label: () => library.name,
				isSubtype: true,
				match: (url: ReadonlyURL) =>
					stripBase(url.pathname) === '/library/music' &&
					(url.searchParams.get('library')?.trim() ?? '') === library.slug
			})),
			...(isAdmin
				? [
						{ href: '/library/import', label: m.nav_import, icon: Download },
						{ href: '/library/unmatched', label: m.nav_unmatchedFiles, icon: FileQuestion }
					]
				: [])
		];

		// Nothing to open under a kind whose every library is hidden from this account.
		const hiddenPaths = (data.libraryNav?.hiddenKinds ?? []).map((kind) =>
			kind === 'movie' ? '/library/movies' : `/library/${kind}`
		);
		const shownLibraryChildren = libraryChildren.filter(({ href }) => !hiddenPaths.includes(href));

		const discoverItem: MenuItem = { href: '/discover', label: m.nav_discover, icon: Compass };
		const libraryItem: MenuItem = {
			label: m.nav_library,
			icon: Library,
			children: shownLibraryChildren
		};
		const calendarItem: MenuItem = { href: '/calendar', label: m.nav_calendar, icon: Calendar };
		const requestsItem: MenuItem = {
			href: '/requests',
			label: m.nav_requests,
			icon: Inbox
		};

		if (!isAdmin) {
			return [
				discoverItem,
				...(shownLibraryChildren.length > 0 ? [libraryItem] : []),
				calendarItem,
				requestsItem
			];
		}

		return [
			{ href: '/', label: m.nav_home, icon: Home },
			discoverItem,
			libraryItem,
			{ href: '/activity', label: m.nav_activity, icon: Activity, badge: () => activityBadge },
			calendarItem,
			requestsItem,
			{
				label: m.nav_liveTv,
				icon: Radio,
				children: [
					{ href: '/livetv/channels', label: m.nav_channels, icon: Tv },
					{ href: '/livetv/epg', label: m.nav_epg, icon: Calendar },
					{ href: '/livetv/recordings', label: m.nav_recordings, icon: CircleDot },
					{ href: '/livetv/accounts', label: m.nav_accounts, icon: User }
				]
			},
			{ href: '/smartlists', label: m.nav_smartLists, icon: List },
			{
				label: m.nav_settings,
				icon: Settings,
				children: [
					{
						href: '/settings/library/libraries',
						label: m.nav_libraryStorage,
						icon: FolderCog,
						match: (url: ReadonlyURL) => stripBase(url.pathname).startsWith('/settings/library')
					},
					{
						href: '/settings/integrations/indexers',
						label: m.nav_integrations,
						icon: Puzzle,
						match: (url: ReadonlyURL) =>
							stripBase(url.pathname).startsWith('/settings/integrations')
					},
					{
						href: '/settings/users',
						label: m.nav_users,
						icon: Users,
						match: (url: ReadonlyURL) => stripBase(url.pathname).startsWith('/settings/users')
					},
					{
						href: '/settings/system/general',
						label: m.nav_system,
						icon: Server,
						match: (url: ReadonlyURL) => stripBase(url.pathname).startsWith('/settings/system')
					},
					{
						href: '/settings/blocklist/releases',
						label: m.nav_blocklist,
						icon: Ban,
						match: (url: ReadonlyURL) => stripBase(url.pathname).startsWith('/settings/blocklist')
					},
					{
						href: '/settings/monitoring/status',
						label: m.nav_monitoring,
						icon: Activity,
						match: (url: ReadonlyURL) => stripBase(url.pathname).startsWith('/settings/monitoring')
					}
				]
			}
		];
	});

	// The palette offers the same, already role-filtered, destinations as the
	// sidebar; sub-entries carry their section name so "Movies" under Library
	// and a sub-library named "Movies" stay distinguishable.
	let isGlobalSearchOpen = $state(false);
	const globalSearchPages = $derived(
		menuItems.flatMap((item) => [
			...(item.href ? [{ href: item.href, label: item.label() }] : []),
			...(item.children ?? []).map((child) => ({
				href: child.href,
				label: `${item.label()} › ${child.label()}`
			}))
		])
	);

	const isMacPlatform = $derived(browser && /Mac|iPhone|iPad/.test(navigator.platform));

	function openGlobalSearch(): void {
		closeMobileDrawer();
		isGlobalSearchOpen = true;
	}

	let appVersion = $state('');

	async function refreshAppVersion(): Promise<void> {
		if (!browser) return;
		try {
			const payload = (await getSystemStatus()) as { version?: string };
			const candidate = payload.version?.trim();
			if (!candidate || candidate === PLACEHOLDER_PACKAGE_VERSION) {
				appVersion = 'dev-local';
				return;
			}
			appVersion = candidate;
		} catch {
			// Keep current version badge if runtime check fails
		}
	}

	const useFocusedLayout = $derived(usesFocusedLayout(stripBase(page.url.pathname)));

	$effect(() => {
		if (useFocusedLayout) {
			closeMobileDrawer();
		}
	});

	$effect(() => {
		void page.url.pathname;
		layoutState.clearMobileSseStatus();
	});

	$effect(() => {
		if (!browser) return;

		void refreshAppVersion();

		const interval = window.setInterval(() => {
			void refreshAppVersion();
		}, 60_000);

		const handleFocus = () => {
			void refreshAppVersion();
		};
		const handleVisibility = () => {
			if (document.visibilityState === 'visible') {
				void refreshAppVersion();
			}
		};

		window.addEventListener('focus', handleFocus);
		document.addEventListener('visibilitychange', handleVisibility);

		return () => {
			window.clearInterval(interval);
			window.removeEventListener('focus', handleFocus);
			document.removeEventListener('visibilitychange', handleVisibility);
		};
	});

	$effect(() => {
		if (!browser) return;
		// Storage access throws when site data is blocked (Firefox ETP etc.)
		let stored: string | null = null;
		let storedPinned: string | null = null;
		try {
			stored = localStorage.getItem(SIDEBAR_EXPANDED_STORAGE_KEY);
			storedPinned = localStorage.getItem(PINNED_SECTIONS_STORAGE_KEY);
		} catch {
			// storage unavailable (blocked cookies / ETP)
		}
		if (stored === 'true' || stored === 'false') {
			layoutState.isSidebarExpanded = stored === 'true';
		}
		if (storedPinned) {
			try {
				const keys = JSON.parse(storedPinned);
				if (Array.isArray(keys)) {
					pinnedMenuSections = new Set(keys as string[]);
				}
			} catch {
				// ignore malformed data
			}
		}
	});

	$effect(() => {
		if (!browser) return;
		try {
			localStorage.setItem(SIDEBAR_EXPANDED_STORAGE_KEY, String(layoutState.isSidebarExpanded));
		} catch {
			// storage unavailable (blocked cookies / ETP)
		}
	});

	// Global scan SSE - lives in the root layout so toast notifications fire
	// regardless of which page the user is on when a scan completes.
	// The monitoring/status sub-layout keeps its own SSE for the progress bar.
	// Operational streams are admin-only; viewer accounts never connect.
	const isAdminUser = $derived(data.user?.role === 'admin');
	// The root layout outlives sign-in: after /login or /setup the role only
	// arrives with refreshAll, without a remount. The URL getters follow the
	// current role, so createSSE connects once an admin is signed in and
	// closes (empty URL) for a viewer or after sign-out.
	const _scanSse = createSSE<{
		status: { scanning?: boolean };
		progress: ScanProgressPayload;
		scanStart: Record<string, unknown>;
		// A full scan sends `results` (one per root folder); a single-folder
		// scan (e.g. right after adding a root folder) sends one `result`.
		scanComplete: { type?: string; results?: unknown[]; result?: unknown };
		scanError: { error?: { message?: string } };
	}>(() => (isAdminUser ? withBase('/api/library/scan/status') : ''), {
		status: (payload) => {
			const inProgress = Boolean(payload.scanning ?? false);
			layoutState.setScanState(inProgress, inProgress ? layoutState.scanProgress : null);
		},
		progress: (payload) => {
			layoutState.setScanState(true, payload);
		},
		scanStart: () => {
			layoutState.setScanState(true, layoutState.scanProgress);
		},
		scanComplete: (payload) => {
			layoutState.setScanState(false, null);
			const count = payload.results?.length ?? (payload.result ? 1 : 0);
			toasts.success(m.settings_general_scanCompleteFoldersScanned({ count }));
			void refreshAll();
		},
		scanError: () => {
			layoutState.setScanState(false, null);
			toasts.error(m.settings_general_scanFailed());
		}
	});

	// Activity counter - the number of downloads still in flight (plus failed
	// ones, which need attention), shown as a badge on the Activity link and
	// as a "(n)" prefix on the tab title so the queue can be followed from any
	// page or from a background tab. Admin-only like the other queue surfaces.
	const QUEUE_STATS_POLL_MS = 20_000;
	let queueStats = $state<QueueStats | null>(null);

	const activityCount = $derived.by(() => {
		if (!queueStats) return { active: 0, failed: 0 };
		const s = queueStats;
		return {
			active:
				s.queuedCount +
				s.downloadingCount +
				s.stalledCount +
				s.awaitingCount +
				s.pausedCount +
				s.postprocessingCount +
				s.importingCount,
			failed: s.failedCount
		};
	});

	const activityBadge = $derived.by<NavBadge | null>(() => {
		const total = activityCount.active + activityCount.failed;
		if (total === 0) return null;
		return { count: total, tone: activityCount.failed > 0 ? 'error' : 'neutral' };
	});

	$effect(() => {
		if (!isAdminUser) {
			// Signed out (or a viewer): drop the last admin counts so the badge
			// and the "(n)" tab-title prefix don't linger on /login.
			queueStats = null;
			return;
		}
		let cancelled = false;
		async function poll() {
			try {
				const res = await getQueueStats();
				if (!cancelled) queueStats = res.data.stats;
			} catch {
				// Transient failure (server restart, network) - keep the last value.
			}
		}
		void poll();
		const interval = setInterval(poll, QUEUE_STATS_POLL_MS);
		const onVisible = () => {
			if (document.visibilityState === 'visible') void poll();
		};
		document.addEventListener('visibilitychange', onVisible);
		return () => {
			cancelled = true;
			clearInterval(interval);
			document.removeEventListener('visibilitychange', onVisible);
		};
	});

	// Pages own their <title> through <svelte:head> and may rewrite it at any
	// time, so the prefix is re-applied whenever the title element changes.
	const TITLE_COUNT_PREFIX = /^\(\d+\) /;
	$effect(() => {
		const count = activityBadge?.count ?? 0;
		const apply = () => {
			const base = document.title.replace(TITLE_COUNT_PREFIX, '');
			const next = count > 0 ? `(${count}) ${base}` : base;
			if (document.title !== next) document.title = next;
		};
		apply();
		const observer = new MutationObserver(apply);
		observer.observe(document.head, { childList: true, subtree: true, characterData: true });
		return () => observer.disconnect();
	});

	// Global sync SSE - shows start/complete toasts from any page.
	const _syncSse = createSSE<{
		status: { inProgress?: boolean };
		syncStart: { timestamp?: string };
		syncStop: { timestamp?: string };
	}>(() => (isAdminUser ? withBase('/api/media-server-stats/sync/status') : ''), {
		status: (payload) => {
			layoutState.setMediaServerSyncing(Boolean(payload.inProgress ?? false));
		},
		syncStart: () => {
			layoutState.setMediaServerSyncing(true);
			toasts.info(m.settings_monitoring_mediaServerSyncStarted());
		},
		syncStop: () => {
			layoutState.setMediaServerSyncing(false);
			toasts.success(m.settings_monitoring_mediaServerSyncComplete());
			void refreshAll();
		}
	});

	// Request-notification feed: one connection for the whole app, regardless
	// of how many NotificationBell instances are mounted (mobile header plus
	// however many page headers render one on desktop) - see
	// notifications.svelte.ts for why the feed moved out of the component.
	if (browser) void notifications.refresh();
	const _notificationsSse = createSSE<{ 'requests:refresh': Record<string, unknown> }>(
		withBase('/api/requests/stream'),
		{
			'requests:refresh': () => {
				void notifications.refresh();
			}
		}
	);

	// An installed app has no browser bar: its status bar follows the header.
	let headerColor = $state('');
	$effect(() => {
		void theme.current;
		headerColor = getComputedStyle(document.documentElement)
			.getPropertyValue('--color-base-200')
			.trim();
	});

	// The manifest link is added after mount so it is not in the served HTML.
	// AdGuard's "Mobile App Banners" filter strips it from that HTML, which
	// breaks the page's styling.
	let mounted = $state(false);
	$effect(() => {
		mounted = true;
	});
</script>

<svelte:head>
	<link rel="icon" type="image/png" href={withBase('/logo.png')} />
	<link rel="apple-touch-icon" href={withBase('/apple-touch-icon.png')} />
	{#if mounted}
		<!-- With cookies, for the instances behind a proxy that asks for a sign-in. -->
		<link rel="manifest" href={withBase('/manifest.webmanifest')} crossorigin="use-credentials" />
	{/if}
	{#if headerColor}
		<meta name="theme-color" content={headerColor} />
	{/if}
</svelte:head>

{#if useFocusedLayout}
	{@render children()}
{:else}
	<!-- A client navigation waits for its data, which on a music page means the
	     MusicBrainz gate and on a detail page a TMDB round trip. Without this the
	     click reads as dead for as long as that takes. -->
	{#if navigating.to}
		<div class="fixed inset-x-0 top-0 z-100 h-0.5 overflow-hidden bg-primary/20">
			<div
				class="h-full w-1/3 animate-[nav-progress_1.2s_ease-in-out_infinite] rounded-full bg-primary"
			></div>
		</div>
	{/if}

	<div class="drawer lg:drawer-open">
		<input
			id="main-drawer"
			type="checkbox"
			class="drawer-toggle"
			bind:checked={isMobileDrawerOpen}
		/>
		<div class="drawer-content flex min-h-screen flex-col bg-base-100 text-base-content">
			<!-- Both headers render and swap via CSS (SSR ships the right one
			     with no hydration flash); the notification bell mounts in each
			     but only the breakpoint-active instance opens its SSE stream. -->
			<!-- Mobile Header -->
			<header class="navbar sticky top-0 z-50 bg-base-200 shadow-sm max-md:min-h-14 lg:hidden">
				<div class="flex-none">
					<label
						for="main-drawer"
						data-dismiss-passthrough
						aria-label={m.nav_openSidebar()}
						class="btn btn-square btn-ghost"
					>
						<Menu class="h-6 w-6" />
					</label>
				</div>
				<div class="mx-2 flex min-w-0 flex-1 items-center gap-2 px-2">
					<img src={withBase('/logo.png')} alt="" class="h-8 w-8 rounded" />
					<div class="relative min-w-0">
						<span class="block truncate pr-10 text-xl leading-tight font-bold">
							{m.common_appName()}
						</span>

						<span
							class="absolute -top-1 right-0 badge h-4 min-h-4 px-1 badge-xs font-semibold badge-warning"
						>
							{m.common_alpha()}
						</span>
					</div>
				</div>
				<div class="flex flex-none items-center gap-2 pr-2">
					<button
						type="button"
						class="btn btn-square btn-ghost btn-sm"
						onclick={openGlobalSearch}
						aria-label={m.search_globalOpen()}
						title={m.search_globalOpen()}
					>
						<Search class="h-5 w-5" />
					</button>
					<NotificationBell />
					{#if layoutState.mobileSseStatus === 'connected'}
						<span class="badge shrink-0 gap-1 badge-success" title={m.common_live()}>
							<Wifi class="h-3 w-3" />
							<span class="sr-only sm:not-sr-only">{m.common_live()}</span>
						</span>
					{:else if layoutState.mobileSseStatus === 'error'}
						<span class="badge shrink-0 gap-1 badge-error" title={m.common_reconnecting()}>
							<WifiOff class="h-3 w-3" />
							<span class="sr-only sm:not-sr-only">{m.common_reconnecting()}</span>
						</span>
					{:else if layoutState.mobileSseStatus === 'connecting'}
						<span class="badge shrink-0 gap-1 badge-warning" title={m.common_connecting()}>
							<Loader2 class="h-3 w-3 animate-spin" />
							<span class="sr-only sm:not-sr-only">{m.common_connecting()}</span>
						</span>
					{/if}
				</div>
			</header>
			<!-- Page Content -->
			<main class="w-full grow p-4">
				{@render children()}
				<ScrollToTopButton />
			</main>
		</div>

		<!-- Sidebar -->
		<div class="drawer-side z-40 overflow-visible">
			<label for="main-drawer" aria-label={m.nav_closeSidebar()} class="drawer-overlay"></label>
			<!-- Fetch each sidebar page's code once its link is on screen, so the
			     first click on a section only waits for its data (which hover
			     already preloads, see app.html), not for its JavaScript too. -->
			<aside
				data-sveltekit-preload-code="viewport"
				data-dismiss-passthrough
				class={[
					`relative z-40 flex h-dvh flex-col overflow-x-visible bg-base-200 transition-[width] duration-300 ease-in-out ${layoutState.isSidebarExpanded ? 'w-64' : 'w-20'}`,
					{ 'sidebar-collapsed': !layoutState.isSidebarExpanded }
				]}
			>
				<!-- Sidebar Header -->
				<div
					class={[
						'relative flex h-16 items-center border-b border-base-300',
						{
							'px-4': layoutState.isSidebarExpanded,
							'px-2': !layoutState.isSidebarExpanded,
							'justify-between': layoutState.isSidebarExpanded,
							'justify-center': !layoutState.isSidebarExpanded
						}
					]}
				>
					{#if layoutState.isSidebarExpanded}
						<div class="flex min-w-0 items-center gap-2">
							<img src={withBase('/logo.png')} alt="" class="h-7 w-7 rounded" />
							<div class="relative min-w-0">
								<span class="block truncate pr-10 text-xl leading-tight font-bold">
									{m.common_appName()}
								</span>

								<span
									class="absolute -top-1 right-0 badge h-4 min-h-4 px-1 badge-xs font-semibold badge-warning"
								>
									{m.common_alpha()}
								</span>
							</div>
						</div>
					{:else}
						<div class="relative -mr-1 -ml-3">
							<div class="grid h-11 w-11 place-items-center rounded-lg bg-base-100/70">
								<img
									src={withBase('/logo.png')}
									alt={m.common_appName()}
									class="h-9 w-9 rounded object-contain"
								/>
							</div>
							<span
								class="absolute bottom-[-0.35rem] left-1/2 badge h-4 min-h-4 -translate-x-1/2 px-1 badge-xs font-semibold badge-warning"
							>
								{m.common_alphaShort()}
							</span>
						</div>
					{/if}
					<button
						class="absolute top-1/2 right-0 z-50 hidden h-6.5 w-6.5 translate-x-1/2 -translate-y-1/2 items-center justify-center overflow-visible rounded-full border border-black/35 bg-base-100/95 shadow-sm transition-colors hover:border-black/45 hover:bg-base-100 lg:flex"
						onclick={() => layoutState.toggleSidebar()}
						aria-label={m.action_toggleSidebar()}
						type="button"
					>
						{#if layoutState.isSidebarExpanded}
							<ChevronLeft class="h-4 w-4" style="stroke-width: 2.8;" />
						{:else}
							<ChevronRight class="h-4 w-4" style="stroke-width: 2.8;" />
						{/if}
					</button>
				</div>

				<!-- Global search (also Ctrl/Cmd+K or `/`). Hidden below lg: the
				     mobile header already has its own search button, and the
				     Ctrl/Cmd+K hint here is meaningless without a keyboard. -->
				<div
					class={[
						'pt-2 max-lg:hidden',
						{
							'px-2': layoutState.isSidebarExpanded,
							flex: !layoutState.isSidebarExpanded,
							'justify-center': !layoutState.isSidebarExpanded
						}
					]}
				>
					{#if layoutState.isSidebarExpanded}
						<button
							type="button"
							class="flex w-full cursor-pointer items-center gap-3 rounded-lg border border-base-300 bg-base-100/60 px-3 py-2 text-sm text-base-content/60 transition-colors hover:bg-base-100 hover:text-base-content"
							onclick={openGlobalSearch}
						>
							<Search class="h-4 w-4 shrink-0" />
							<span class="truncate">{m.search_globalOpen()}</span>
							<kbd class="ml-auto kbd kbd-xs">{isMacPlatform ? '⌘K' : 'Ctrl K'}</kbd>
						</button>
					{:else}
						<button
							type="button"
							class="btn btn-square btn-ghost"
							onclick={openGlobalSearch}
							aria-label={m.search_globalOpen()}
							title={m.search_globalOpen()}
						>
							<Search class="h-4.5 w-4.5" />
						</button>
					{/if}
				</div>

				<!-- Navigation -->
				<div
					class={[
						'min-h-0 grow overflow-y-auto',
						{
							'px-2': layoutState.isSidebarExpanded,
							'pl-2': !layoutState.isSidebarExpanded,
							'pr-0': !layoutState.isSidebarExpanded,
							'pt-2': layoutState.isSidebarExpanded,
							'pt-1': !layoutState.isSidebarExpanded
						}
					]}
				>
					<ul
						class="menu flex-nowrap gap-1 {layoutState.isSidebarExpanded
							? ''
							: 'sidebar-collapsed-shell px-1 py-2'}"
					>
						{#each menuItems as item (item.label)}
							<li class={layoutState.isSidebarExpanded ? 'w-full' : 'mx-auto w-11'}>
								{#if item.children}
									{#if layoutState.isSidebarExpanded}
										{const sectionKey = $derived(getMenuSectionKey(item))}
										{const isPinned = $derived(pinnedMenuSections.has(sectionKey))}
										<details
											open={isItemActive(item) || expandedMenuSection === sectionKey || isPinned}
											class="group/nav-section"
										>
											<summary
												class={[
													'flex w-full items-center gap-3 rounded-lg px-3 py-2.5',
													{ 'active-nav': isItemActive(item) }
												]}
												onclick={(event) => {
													event.preventDefault();
													handleSubmenuToggle(item);
												}}
											>
												<item.icon class="h-4.5 w-4.5 shrink-0" />
												<span class="truncate">{item.label()}</span>
												<button
													type="button"
													class="ml-auto rounded p-0.5 transition-all {isPinned
														? 'text-primary opacity-90'
														: 'opacity-0 group-hover/nav-section:opacity-40 hover:opacity-70!'}"
													title={isPinned ? m.nav_unpinMenu() : m.nav_pinMenu()}
													onclick={(event) => {
														event.stopPropagation();
														togglePinnedSection(sectionKey);
													}}
												>
													<Pin class="h-3 w-3 {isPinned ? 'fill-primary' : ''}" />
												</button>
												<ChevronDown
													class="nav-chevron h-4 w-4 shrink-0 text-base-content/60 transition-transform duration-200 group-open/nav-section:rotate-180 {isPinned
														? 'opacity-30'
														: ''}"
												/>
											</summary>
											<ul>
												{#each item.children as child (child.href)}
													<li>
														<a
															href={buildNavHref(child.href)}
															class={[
																'flex w-full items-center gap-3 rounded-lg px-3 py-2',
																{ 'pl-8': child.isSubtype, active: isChildActive(child) }
															]}
															onclick={(event) => handleNavClick(event, child.href)}
														>
															{#if child.icon}
																<child.icon class="h-4.25 w-4.25 shrink-0" />
															{/if}
															{#if child.isSubtype}
																<span class="font-mono text-xs text-base-content/40">|-</span>
															{/if}
															<span class="truncate">{child.label()}</span>
														</a>
													</li>
												{/each}
											</ul>
										</details>
									{:else}
										<button
											class={[
												'flex w-full items-center justify-center rounded-lg px-3 py-3',
												{ 'active-nav': isItemActive(item) }
											]}
											onclick={() => handleCollapsedParentClick(item)}
											title={item.label()}
										>
											<item.icon class="h-5 w-5 shrink-0" />
										</button>
									{/if}
								{:else}
									{const badge = $derived(item.badge?.() ?? null)}
									<a
										href={buildNavHref(item.href!)}
										class={[
											'flex w-full items-center gap-3 rounded-lg px-3 py-2.5',
											{
												'justify-center': !layoutState.isSidebarExpanded,
												'py-3': !layoutState.isSidebarExpanded,
												active: isItemActive(item)
											}
										]}
										title={!layoutState.isSidebarExpanded ? item.label() : ''}
										onclick={(event) => handleNavClick(event, item.href!)}
									>
										<span class="relative shrink-0">
											<item.icon
												class="{layoutState.isSidebarExpanded ? 'h-4.5 w-4.5' : 'h-5 w-5'} shrink-0"
											/>
											{#if badge && !layoutState.isSidebarExpanded}
												<span
													class="absolute -top-2 -right-2.5 badge h-4 min-h-4 px-1 badge-xs font-semibold {badge.tone ===
													'error'
														? 'badge-error'
														: 'badge-primary'}"
												>
													{badge.count}
												</span>
											{/if}
										</span>
										{#if layoutState.isSidebarExpanded}
											<span class="truncate">{item.label()}</span>
											{#if badge}
												<span
													class="ml-auto badge badge-sm font-semibold {badge.tone === 'error'
														? 'badge-error'
														: 'badge-primary'}"
												>
													{badge.count}
												</span>
											{/if}
										{/if}
									</a>
								{/if}
							</li>
						{/each}
					</ul>
				</div>

				<!-- Sidebar Footer -->
				<div class="border-t border-base-300 p-2">
					{#if layoutState.isSidebarExpanded}
						<div class="rounded-xl border border-base-300/70 bg-base-100/70 p-2 shadow-sm">
							<div class="flex items-center justify-between px-2 pb-2">
								<span class="text-xs tracking-wide text-base-content/50">{appVersion ?? ''}</span>
								<div class="flex items-center gap-1.5">
									<div class="flex items-center gap-0.5 lg:hidden">
										{#if isAdminUser}
											<button
												type="button"
												class="btn btn-ghost px-1 text-base-content/40 btn-xs hover:text-base-content/70"
												title={m.bugreport_title()}
												onclick={() => bugReport.openReport()}
											>
												<Bug class="h-3.5 w-3.5" />
											</button>
										{/if}
										<a
											href={DISCORD_URL}
											target="_blank"
											rel="noopener noreferrer"
											class="btn btn-ghost px-1 text-base-content/40 btn-xs hover:text-base-content/70"
											title="Discord"
										>
											<svg
												xmlns="http://www.w3.org/2000/svg"
												class="h-3.5 w-3.5"
												viewBox="0 0 24 24"
												fill="currentColor"
											>
												<path
													d="M20.317 4.492c-1.53-.69-3.17-1.2-4.885-1.49a.075.075 0 0 0-.079.036c-.21.369-.444.85-.608 1.23a18.566 18.566 0 0 0-5.487 0 12.36 12.36 0 0 0-.617-1.23A.077.077 0 0 0 8.562 3c-1.714.29-3.354.8-4.885 1.491a.07.07 0 0 0-.032.027C.533 9.093-.32 13.555.099 17.961a.08.08 0 0 0 .031.055 20.03 20.03 0 0 0 5.993 2.98.078.078 0 0 0 .084-.026 13.83 13.83 0 0 0 1.226-1.963.074.074 0 0 0-.041-.104 13.175 13.175 0 0 1-1.872-.878.075.075 0 0 1-.008-.125c.126-.093.252-.19.372-.287a.075.075 0 0 1 .078-.01c3.927 1.764 8.18 1.764 12.061 0a.075.075 0 0 1 .079.009c.12.098.245.195.372.288a.075.075 0 0 1-.006.125c-.598.344-1.22.635-1.873.877a.075.075 0 0 0-.041.105c.36.687.772 1.341 1.225 1.962a.077.077 0 0 0 .084.028 19.963 19.963 0 0 0 6.002-2.981.076.076 0 0 0 .032-.054c.5-5.094-.838-9.52-3.549-13.442a.06.06 0 0 0-.031-.028z"
												></path>
												<ellipse
													cx="8.5"
													cy="12.5"
													rx="1.5"
													ry="1.65"
													fill="var(--discord-eye, white)"
												></ellipse>
												<ellipse
													cx="15.5"
													cy="12.5"
													rx="1.5"
													ry="1.65"
													fill="var(--discord-eye, white)"
												></ellipse>
											</svg>
										</a>
										<a
											href={GITHUB_URL}
											target="_blank"
											rel="noopener noreferrer"
											class="btn btn-ghost px-1 text-base-content/40 btn-xs hover:text-base-content/70"
											title="GitHub"
										>
											<svg
												xmlns="http://www.w3.org/2000/svg"
												class="h-3.5 w-3.5"
												viewBox="0 0 24 24"
												fill="currentColor"
											>
												<path
													d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.531 1.032 1.531 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0 1 12 6.844a9.59 9.59 0 0 1 2.504.337c1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.02 10.02 0 0 0 22 12.017C22 6.484 17.522 2 12 2z"
												></path>
											</svg>
										</a>
									</div>
									<div class="hidden items-center lg:flex">
										{#if layoutState.mobileSseStatus === 'connected'}
											<span class="badge gap-1 badge-xs badge-success">
												<Wifi class="h-3 w-3" />
												{m.common_live()}
											</span>
										{:else if layoutState.mobileSseStatus === 'error'}
											<span class="badge gap-1 badge-xs badge-warning">
												<Loader2 class="h-3 w-3 animate-spin" />
												{m.common_reconnecting()}
											</span>
										{:else if layoutState.mobileSseStatus === 'connecting'}
											<span class="badge gap-1 badge-xs badge-info">
												<Loader2 class="h-3 w-3 animate-spin" />
												{m.common_connecting()}
											</span>
										{/if}
									</div>
								</div>
							</div>
							<div class="space-y-1 border-t border-base-300/70 pt-2">
								<LanguageSelector
									triggerId="sidebar-language-trigger"
									class="dropdown-top w-full"
									showLabel={true}
								/>
								<ThemeSelector
									triggerId="sidebar-theme-trigger"
									class="dropdown-top w-full"
									showLabel={true}
								/>
							</div>
							<div class="mt-2 border-t border-base-300/70 pt-2">
								{#if data.user}
									<a
										href={resolvePath('/profile')}
										class="mb-1 flex items-center gap-2 rounded-lg px-2 py-1.5 transition-colors hover:bg-base-200"
										title={m.nav_profile()}
										onclick={closeMobileDrawer}
									>
										<UserAvatar
											name={data.user.displayUsername || data.user.username || '?'}
											src={(data.user.image && withBase(data.user.image)) ??
												(data.user.mediaServerId
													? withBase(`/api/user/media-server/avatar/${data.user.mediaServerId}`)
													: null)}
										/>
										<span class="min-w-0 flex-1">
											<span class="block truncate text-sm font-medium">
												{data.user.displayUsername || data.user.username}
											</span>
											{#if data.user.sidebarShowUsername && data.user.username}
												<span class="block truncate text-xs text-base-content/50">
													{data.user.username}
												</span>
											{/if}
										</span>
									</a>
								{/if}
								<div class="flex items-center gap-1">
									<button
										class="btn flex-1 justify-start btn-ghost text-error btn-sm hover:bg-error/10"
										onclick={handleLogout}
										disabled={isLoggingOut}
										title={m.action_logout()}
									>
										{#if isLoggingOut}
											<span class="loading loading-xs loading-spinner"></span>
										{:else}
											<LogOut class="h-4 w-4" />
										{/if}
										<span class="ml-2">{m.action_logout()}</span>
									</button>
									<div class="hidden items-center gap-0.5 lg:flex">
										{#if isAdminUser}
											<button
												type="button"
												class="btn btn-ghost px-2 text-base-content/40 btn-xs hover:text-base-content/70"
												title={m.bugreport_title()}
												onclick={() => bugReport.openReport()}
											>
												<Bug class="h-3.5 w-3.5" />
											</button>
										{/if}
										<a
											href={DISCORD_URL}
											target="_blank"
											rel="noopener noreferrer"
											class="btn btn-ghost px-2 text-base-content/40 btn-xs hover:text-base-content/70"
											title="Discord"
										>
											<svg
												xmlns="http://www.w3.org/2000/svg"
												class="h-3.5 w-3.5"
												viewBox="0 0 24 24"
												fill="currentColor"
											>
												<path
													d="M20.317 4.492c-1.53-.69-3.17-1.2-4.885-1.49a.075.075 0 0 0-.079.036c-.21.369-.444.85-.608 1.23a18.566 18.566 0 0 0-5.487 0 12.36 12.36 0 0 0-.617-1.23A.077.077 0 0 0 8.562 3c-1.714.29-3.354.8-4.885 1.491a.07.07 0 0 0-.032.027C.533 9.093-.32 13.555.099 17.961a.08.08 0 0 0 .031.055 20.03 20.03 0 0 0 5.993 2.98.078.078 0 0 0 .084-.026 13.83 13.83 0 0 0 1.226-1.963.074.074 0 0 0-.041-.104 13.175 13.175 0 0 1-1.872-.878.075.075 0 0 1-.008-.125c.126-.093.252-.19.372-.287a.075.075 0 0 1 .078-.01c3.927 1.764 8.18 1.764 12.061 0a.075.075 0 0 1 .079.009c.12.098.245.195.372.288a.075.075 0 0 1-.006.125c-.598.344-1.22.635-1.873.877a.075.075 0 0 0-.041.105c.36.687.772 1.341 1.225 1.962a.077.077 0 0 0 .084.028 19.963 19.963 0 0 0 6.002-2.981.076.076 0 0 0 .032-.054c.5-5.094-.838-9.52-3.549-13.442a.06.06 0 0 0-.031-.028z"
												></path>
												<ellipse
													cx="8.5"
													cy="12.5"
													rx="1.5"
													ry="1.65"
													fill="var(--discord-eye, white)"
												></ellipse>
												<ellipse
													cx="15.5"
													cy="12.5"
													rx="1.5"
													ry="1.65"
													fill="var(--discord-eye, white)"
												></ellipse>
											</svg>
										</a>
										<a
											href={GITHUB_URL}
											target="_blank"
											rel="noopener noreferrer"
											class="btn btn-ghost px-2 text-base-content/40 btn-xs hover:text-base-content/70"
											title="GitHub"
										>
											<svg
												xmlns="http://www.w3.org/2000/svg"
												class="h-3.5 w-3.5"
												viewBox="0 0 24 24"
												fill="currentColor"
											>
												<path
													d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.531 1.032 1.531 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0 1 12 6.844a9.59 9.59 0 0 1 2.504.337c1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.02 10.02 0 0 0 22 12.017C22 6.484 17.522 2 12 2z"
												></path>
											</svg>
										</a>
									</div>
								</div>
							</div>
						</div>
					{:else}
						<div
							class="-mx-0.8 w-full rounded-xl border border-base-300/70 bg-base-100/70 p-2 shadow-sm"
						>
							<div class="flex flex-col items-center gap-1">
								<button
									class="btn w-full justify-center btn-ghost btn-sm"
									title={m.ui_selectLanguage()}
									onclick={() => openFooterDropdownOnExpand('language')}
								>
									<Globe class="h-5 w-5" />
								</button>
								<button
									class="btn w-full justify-center btn-ghost btn-sm"
									title={m.ui_selectTheme()}
									onclick={() => openFooterDropdownOnExpand('theme')}
								>
									<Palette class="h-5 w-5" />
								</button>
								<button
									class="btn w-full justify-center btn-ghost text-error btn-sm hover:bg-error/10"
									onclick={handleLogout}
									disabled={isLoggingOut}
									title={m.action_logout()}
								>
									{#if isLoggingOut}
										<span class="loading loading-xs loading-spinner"></span>
									{:else}
										<LogOut class="h-4 w-4" />
									{/if}
								</button>
								{#if layoutState.mobileSseStatus}
									{#if layoutState.mobileSseStatus === 'connected'}
										<span class="badge gap-1 badge-xs badge-success">
											<Wifi class="h-3 w-3" />
										</span>
									{:else if layoutState.mobileSseStatus === 'error'}
										<span class="badge gap-1 badge-xs badge-warning">
											<Loader2 class="h-3 w-3 animate-spin" />
										</span>
									{:else if layoutState.mobileSseStatus === 'connecting'}
										<span class="badge gap-1 badge-xs badge-info">
											<Loader2 class="h-3 w-3 animate-spin" />
										</span>
									{/if}
								{/if}
							</div>
						</div>
					{/if}
				</div>
			</aside>
		</div>
	</div>
	<!-- Global search palette: Ctrl/Cmd+K, `/`, or the sidebar/header buttons -->
	<GlobalSearchPalette bind:open={isGlobalSearchOpen} pages={globalSearchPages} />
{/if}

<!-- Global Toast Notifications -->
<Toasts />

<!-- Global bug-report modal (admin entry points: sidebar bug icon, error page) -->
{#if isAdminUser}
	<BugReportModal />
{/if}
