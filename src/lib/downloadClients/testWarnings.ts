import * as m from '#lib/paraglide/messages.js';
import type { ConnectionTestResult } from '#lib/types/downloadClient.js';
import { describeUnreachableFolders } from './unreachableFolders.js';

/** qBittorrent's `max_ratio_act`: remove the torrent, alone or with its files. */
const REMOVES_TORRENT = [1, 3];

/** What a passed connection test still has to tell the user. */
export function describeTestWarnings(details: ConnectionTestResult['details']): string[] {
	const action = details?.maxRatioAction;
	return [
		...describeUnreachableFolders(details?.unreachableFolders),
		...(action !== undefined && REMOVES_TORRENT.includes(action)
			? [m.downloadClients_removesAtSeedLimit()]
			: [])
	];
}
