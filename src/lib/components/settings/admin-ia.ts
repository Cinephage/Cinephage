import type { Component } from 'svelte';
import {
	Activity,
	Archive,
	Ban,
	BarChart2,
	Bell,
	Bug,
	DatabaseSearch,
	Download,
	Film,
	Filter,
	FolderSync,
	FileSignature,
	History,
	Import,
	Inbox,
	Languages,
	Library,
	ListTodo,
	Monitor,
	MonitorPlay,
	Plug,
	Puzzle,
	ScrollText,
	Server,
	Shield,
	Trash2,
	Tv,
	Zap
} from '@lucide/svelte';
import * as m from '#lib/paraglide/messages.js';
import { stripBase } from '#lib/paths.js';

export type AdminSectionId = 'settings' | 'system' | 'users';

export interface AdminDestination {
	href: string;
	label: () => string;
	description: () => string;
	icon: Component;
	/** Extra path prefixes that belong to this destination, on top of `href`. */
	matches?: string[];
}

export interface AdminGroup {
	id: string;
	label: () => string;
	destinations: AdminDestination[];
}

export interface AdminSection {
	id: AdminSectionId;
	label: () => string;
	groups: AdminGroup[];
}

export const settingsGroups: AdminGroup[] = [
	{
		id: 'library',
		label: () => m.nav_library(),
		destinations: [
			{
				href: '/settings/library/libraries',
				label: () => m.nav_libraries(),
				description: () => m.settings_general_librariesDescription(),
				icon: Library
			},
			{
				href: '/settings/library/file-management',
				label: () => m.settings_library_tabFileManagement(),
				description: () => m.settings_fileManagement_pageDescription(),
				icon: FolderSync
			},
			{
				href: '/settings/library/naming',
				label: () => m.nav_naming(),
				description: () => m.settings_naming_subtitle(),
				icon: FileSignature
			},
			{
				href: '/settings/library/cleanup',
				label: () => m.settings_library_tabCleanup(),
				description: () => m.cleanup_subtitle(),
				icon: Trash2
			},
			{
				href: '/settings/library/languages',
				label: () => m.settings_ia_languagesSubtitles(),
				description: () => m.settings_languages_subtitle(),
				icon: Languages
			}
		]
	},
	{
		id: 'quality',
		label: () => m.settings_ia_groupQuality(),
		destinations: [
			{
				href: '/settings/library/quality',
				label: () => m.nav_qualitySettings(),
				description: () => m.settings_quality_subtitle(),
				icon: Shield
			},
			{
				href: '/settings/library/filters',
				label: () => m.settings_filters_heading(),
				description: () => m.settings_filters_subtitle(),
				icon: Filter
			},
			{
				href: '/settings/blocklist/releases',
				label: () => m.nav_blocklist(),
				description: () => m.blocklist_pageSubtitle(),
				icon: Ban,
				matches: ['/settings/blocklist']
			}
		]
	},
	{
		id: 'acquisition',
		label: () => m.settings_ia_groupAcquisition(),
		destinations: [
			{
				href: '/settings/integrations/indexers',
				label: () => m.nav_indexers(),
				description: () => m.settings_integrations_indexers_subtitle(),
				icon: DatabaseSearch
			},
			{
				href: '/settings/integrations/download-clients',
				label: () => m.nav_downloadClients(),
				description: () => m.settings_integrations_downloadClients_subtitle(),
				icon: Download
			},
			{
				href: '/settings/integrations/nntp-servers',
				label: () => m.nav_nntpServers(),
				description: () => m.settings_integrations_nntpServers_subtitle(),
				icon: Server
			},
			{
				href: '/settings/system/captcha',
				label: () => m.nav_captchaSolver(),
				description: () => m.settings_integrations_captcha_subtitle(),
				icon: Puzzle
			}
		]
	},
	{
		id: 'connections',
		label: () => m.settings_ia_groupConnections(),
		destinations: [
			{
				href: '/settings/system/metadata-providers',
				label: () => m.nav_metadataProviders(),
				description: () => m.settings_system_metadataProviders_subtitle(),
				icon: Film
			},
			{
				href: '/settings/integrations/media-browsers',
				label: () => m.nav_mediaServers(),
				description: () => m.settings_integrations_mediaBrowsers_subtitle(),
				icon: Monitor
			},
			{
				href: '/settings/integrations/notifications',
				label: () => m.nav_notifications(),
				description: () => m.notifications_subtitle(),
				icon: Bell
			},
			{
				href: '/settings/system/cinephage',
				label: () => m.settings_cinephage_heading(),
				description: () => m.settings_cinephage_description(),
				icon: Zap
			},
			{
				href: '/settings/integrations/livetv',
				label: () => m.nav_liveTv(),
				description: () => m.settings_ia_liveTvDesc(),
				icon: Tv
			}
		]
	},
	{
		id: 'instance',
		label: () => m.settings_ia_groupInstance(),
		destinations: [
			{
				href: '/settings/system/general',
				label: () => m.nav_general(),
				description: () => m.settings_system_general_subtitle(),
				icon: Server
			},
			{
				href: '/settings/system/requests',
				label: () => m.settings_ia_requestPolicy(),
				description: () => m.settings_ia_requestPolicyDesc(),
				icon: Inbox
			},
			{
				href: '/settings/system/playback',
				label: () => m.nav_playback(),
				description: () => m.settings_playback_subtitle(),
				icon: MonitorPlay
			},
			{
				href: '/settings/system/retention',
				label: () => m.settings_ia_dataRetention(),
				description: () => m.settings_ia_dataRetentionDesc(),
				icon: History
			}
		]
	}
];

export const systemGroups: AdminGroup[] = [
	{
		id: 'diagnostics',
		label: () => m.settings_ia_groupDiagnostics(),
		destinations: [
			{
				href: '/settings/monitoring/status',
				label: () => m.settings_ia_statusLabel(),
				description: () => m.status_dashboard_subtitle(),
				icon: Activity,
				matches: ['/settings/monitoring/status']
			},
			{
				href: '/settings/monitoring/integrations',
				label: () => m.settings_integrationHealth_heading(),
				description: () => m.settings_integrationHealth_subtitle(),
				icon: Plug
			},
			{
				href: '/settings/monitoring/tasks',
				label: () => m.nav_tasks(),
				description: () => m.settings_tasks_subtitle(),
				icon: ListTodo
			},
			{
				href: '/settings/monitoring/logs',
				label: () => m.nav_logs(),
				description: () => m.settings_logs_subtitle(),
				icon: ScrollText
			},
			{
				href: '/settings/monitoring/reports',
				label: () => m.settings_monitoring_tabReports(),
				description: () => m.settings_ia_reportsDesc(),
				icon: BarChart2
			}
		]
	},
	{
		id: 'maintenance',
		label: () => m.settings_ia_groupMaintenance(),
		destinations: [
			{
				href: '/settings/system/backup',
				label: () => m.nav_backupRestore(),
				description: () => m.settings_system_backup_subtitle(),
				icon: Archive
			},
			{
				href: '/settings/system/imports',
				label: () => m.settings_ia_imports(),
				description: () => m.settings_ia_importsDescription(),
				icon: Import
			},
			{
				href: '/settings/monitoring/bug-report',
				label: () => m.settings_monitoring_tabBugReport(),
				description: () => m.settings_ia_bugReportDesc(),
				icon: Bug
			}
		]
	}
];

interface ResolvedDestination {
	section: AdminSectionId;
	group: AdminGroup;
	destination: AdminDestination;
}

function destinationMatches(destination: AdminDestination, path: string): boolean {
	const prefixes = [destination.href, ...(destination.matches ?? [])];
	return prefixes.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

function resolveDestination(path: string): ResolvedDestination | null {
	let best: ResolvedDestination | null = null;
	let bestLength = -1;
	for (const [section, groups] of [
		['settings', settingsGroups],
		['system', systemGroups]
	] as const) {
		for (const group of groups) {
			for (const destination of group.destinations) {
				if (destinationMatches(destination, path) && destination.href.length > bestLength) {
					best = { section, group, destination };
					bestLength = destination.href.length;
				}
			}
		}
	}
	return best;
}

export interface AdminCrumb {
	label: string;
	href?: string;
}

/** Which of the three admin sections owns the current path. */
export function adminSectionForPath(pathname: string): AdminSectionId | null {
	const path = stripBase(pathname).replace(/\/+$/, '') || '/';
	if (path === '/settings') return 'settings';
	if (path === '/settings/system') return 'system';
	if (path === '/settings/users') return 'users';
	if (path.startsWith('/settings/users/')) return 'users';
	const resolved = resolveDestination(path);
	if (resolved) return resolved.section;
	if (path.startsWith('/settings/monitoring')) return 'system';
	if (path.startsWith('/settings')) return 'settings';
	return null;
}

/** Breadcrumb trail for a settings/admin page. Empty on hubs and outside the admin area. */
export function adminCrumbs(pathname: string): AdminCrumb[] {
	const path = stripBase(pathname).replace(/\/+$/, '') || '/';
	if (path === '/settings' || path === '/settings/system' || path === '/settings/users') return [];
	if (path.startsWith('/settings/users/')) {
		return [
			{ label: m.nav_users(), href: '/settings/users' },
			{ label: m.users_accountsTitle(), href: '/settings/users' }
		];
	}
	const resolved = resolveDestination(path);
	if (!resolved) return [];
	const root: AdminCrumb =
		resolved.section === 'system'
			? { label: m.nav_system(), href: '/settings/system' }
			: { label: m.nav_settings(), href: '/settings' };
	return [root, { label: resolved.group.label() }, { label: resolved.destination.label() }];
}
