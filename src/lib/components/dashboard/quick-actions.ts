import type { DashboardConfig } from '#lib/types/dashboard.js';

/** The indexers do not count here: the built-in streaming one exists from the first start. */
export function needsSetup(config: DashboardConfig, hasLibraryContent: boolean): boolean {
	return config.downloadClientCount === 0 && config.rootFolderCount === 0 && !hasLibraryContent;
}
