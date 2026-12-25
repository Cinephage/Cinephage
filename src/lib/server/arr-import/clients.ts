/** Translates the download clients of Radarr and Sonarr. */

import type {
	DownloadClientImplementation,
	DownloadClientInput,
	DownloadInitialState
} from '#lib/types/downloadClient.js';
import type { ArrApp } from '#lib/shared/arr-import.js';
import type { ArrDownloadClient, ArrPathMapping } from './ArrClient.js';

const IMPLEMENTATIONS: Record<string, DownloadClientImplementation> = {
	QBittorrent: 'qbittorrent',
	Transmission: 'transmission',
	Deluge: 'deluge',
	RTorrent: 'rtorrent',
	Aria2: 'aria2',
	Sabnzbd: 'sabnzbd',
	Nzbget: 'nzbget'
};
/** What lets somebody in: a password, an API key or a token. */
const SECRET_FIELDS: Partial<Record<DownloadClientImplementation, string>> = {
	sabnzbd: 'apiKey',
	aria2: 'secretToken'
};

export type ConvertedClient = DownloadClientInput & { host: string; port: number };

const reader = (client: ArrDownloadClient) => (name: string) =>
	client.fields.find((field) => field.name.toLowerCase() === name.toLowerCase())?.value;

const text = (value: unknown) => (typeof value === 'string' && value !== '' ? value : null);

/** Null when Cinephage has no such client. */
export function convertClient(
	client: ArrDownloadClient,
	app: ArrApp,
	mappings: ArrPathMapping[],
	secret?: string
): ConvertedClient | null {
	const implementation = IMPLEMENTATIONS[client.implementation];
	const field = reader(client);
	const host = text(field('host'));
	const port = Number(field('port'));
	if (!implementation || !host || !port) return null;

	const isMovies = app === 'radarr';
	const category = text(field(isMovies ? 'movieCategory' : 'tvCategory'));
	const isFirst = (name: string) => Number(field(name)) > 0;
	const mapping = mappings.find((item) => item.host.toLowerCase() === host.toLowerCase());
	return {
		name: client.name,
		implementation,
		enabled: client.enable,
		priority: client.priority,
		host,
		port,
		useSsl: field('useSsl') === true,
		urlBase: text(field('urlBase')) ?? text(field('rpcPath')),
		username: text(field('username')),
		password: secret || readableSecret(client),
		...(category ? { [isMovies ? 'movieCategory' : 'tvCategory']: category } : {}),
		recentPriority: isFirst(isMovies ? 'recentMoviePriority' : 'recentTvPriority')
			? 'high'
			: 'normal',
		olderPriority: isFirst(isMovies ? 'olderMoviePriority' : 'olderTvPriority') ? 'high' : 'normal',
		initialState: initialState(client),
		sequentialDownload: field('sequentialOrder') === true,
		downloadPathRemote: mapping?.remotePath ?? null,
		downloadPathLocal: mapping?.localPath ?? null
	};
}

function initialState(client: ArrDownloadClient): DownloadInitialState {
	const field = reader(client);
	if (field('addPaused') === true || field('addStopped') === true) return 'pause';
	if (client.implementation !== 'QBittorrent') return 'start';
	return (['start', 'force', 'pause'] as const)[Number(field('initialState'))] ?? 'start';
}

function storedSecret(client: ArrDownloadClient): string | null {
	const implementation = IMPLEMENTATIONS[client.implementation];
	return text(reader(client)((implementation && SECRET_FIELDS[implementation]) ?? 'password'));
}

const isMasked = (secret: string) => /^\*+$/.test(secret);

/** Recent versions answer with asterisks. */
function readableSecret(client: ArrDownloadClient): string | null {
	const secret = storedSecret(client);
	return secret && !isMasked(secret) ? secret : null;
}

export function needsSecret(client: ArrDownloadClient): boolean {
	const secret = storedSecret(client);
	return secret !== null && isMasked(secret);
}
