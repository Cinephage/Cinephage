/**
 * Runs Jellyfin's own first-start wizard for the user.
 *
 * The one-command installer starts an empty Jellyfin. This creates its
 * administrator with the login the installer generated, adds the Cinephage
 * library folders (both programs see them under the same path), has it look for
 * what they already hold and returns an API key for Cinephage.
 */

import { createChildLogger } from '#lib/logging/index.js';
import type { RootFolder } from '#lib/types/downloadClient.js';

const logger = createChildLogger({ module: 'JellyfinSetup', logDomain: 'system' });

const APP_NAME = 'Cinephage';
const REQUEST_TIMEOUT_MS = 20_000;
/** A first start creates its database and can take a while on a small machine. */
const READY_TIMEOUT_MS = 60_000;
const READY_POLL_MS = 2_000;

const COLLECTION_TYPES: Partial<Record<RootFolder['mediaType'], string>> = {
	movie: 'movies',
	tv: 'tvshows',
	music: 'music'
};

export interface JellyfinSetupOptions {
	url: string;
	username: string;
	password: string;
	folders: Array<Pick<RootFolder, 'name' | 'path' | 'mediaType'>>;
	readyTimeoutMs?: number;
	pollMs?: number;
}

export type JellyfinSetupResult =
	| { success: true; apiKey: string }
	| { success: false; error: 'not-ready' | 'already-configured' | 'failed'; detail?: string };

class JellyfinRequestError extends Error {
	constructor(
		readonly status: number,
		path: string
	) {
		super(`Jellyfin answered ${status} to ${path}`);
	}
}

function authorization(token?: string): string {
	const parts = [
		`Client="${APP_NAME}"`,
		`Device="${APP_NAME}"`,
		'DeviceId="cinephage-setup"',
		'Version="1.0"'
	];
	if (token) parts.push(`Token="${token}"`);
	return `MediaBrowser ${parts.join(', ')}`;
}

async function call<T>(
	baseUrl: string,
	method: 'GET' | 'POST',
	path: string,
	{ body, token }: { body?: unknown; token?: string } = {}
): Promise<T | null> {
	const response = await fetch(`${baseUrl}${path}`, {
		method,
		headers: {
			Accept: 'application/json',
			Authorization: authorization(token),
			...(body === undefined ? {} : { 'Content-Type': 'application/json' })
		},
		body: body === undefined ? undefined : JSON.stringify(body),
		signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
	});
	if (!response.ok) throw new JellyfinRequestError(response.status, path.split('?')[0]);
	const text = await response.text();
	return text ? (JSON.parse(text) as T) : null;
}

async function waitUntilReady(
	baseUrl: string,
	timeoutMs: number,
	pollMs: number
): Promise<{ StartupWizardCompleted?: boolean } | null> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		try {
			const info = await call<{ StartupWizardCompleted?: boolean }>(
				baseUrl,
				'GET',
				'/System/Info/Public'
			);
			if (info) return info;
		} catch {
			// Not listening yet, or still answering 503 while it starts.
		}
		if (Date.now() + pollMs > deadline) return null;
		await new Promise((resolve) => setTimeout(resolve, pollMs));
	}
}

async function completeStartupWizard(
	baseUrl: string,
	username: string,
	password: string
): Promise<void> {
	// Reading the first user is what makes Jellyfin create it; without this the
	// update below has nobody to rename.
	await call(baseUrl, 'GET', '/Startup/User');
	await call(baseUrl, 'POST', '/Startup/User', { body: { Name: username, Password: password } });
	await call(baseUrl, 'POST', '/Startup/RemoteAccess', {
		body: { EnableRemoteAccess: true, EnableAutomaticPortMapping: false }
	});
	await call(baseUrl, 'POST', '/Startup/Complete');
}

async function addLibraries(
	baseUrl: string,
	token: string,
	folders: JellyfinSetupOptions['folders']
): Promise<number> {
	const existing =
		(await call<Array<{ Name?: string; Locations?: string[] }>>(
			baseUrl,
			'GET',
			'/Library/VirtualFolders',
			{ token }
		)) ?? [];
	const knownPaths = new Set(existing.flatMap((library) => library.Locations ?? []));

	let added = 0;
	for (const { name, path, mediaType } of folders) {
		const collectionType = COLLECTION_TYPES[mediaType];
		if (!collectionType || knownPaths.has(path)) continue;
		const query = new URLSearchParams({ name, collectionType, refreshLibrary: 'false' });
		await call(baseUrl, 'POST', `/Library/VirtualFolders?${query}`, {
			token,
			body: { LibraryOptions: { PathInfos: [{ Path: path }] } }
		});
		added++;
	}
	return added;
}

/** Without it, files already in the folders only show up at Jellyfin's next own scan. */
async function startScan(baseUrl: string, token: string): Promise<void> {
	try {
		await call(baseUrl, 'POST', '/Library/Refresh', { token });
	} catch (error) {
		// Everything else is set up, and Jellyfin scans by itself later.
		logger.warn({ err: error }, 'Jellyfin did not start scanning its new libraries');
	}
}

async function createApiKey(baseUrl: string, token: string): Promise<string | null> {
	const find = async () => {
		const keys = await call<{ Items?: Array<{ AppName?: string; AccessToken?: string }> }>(
			baseUrl,
			'GET',
			'/Auth/Keys',
			{ token }
		);
		return keys?.Items?.find((key) => key.AppName === APP_NAME)?.AccessToken ?? null;
	};

	const existing = await find();
	if (existing) return existing;
	await call(baseUrl, 'POST', `/Auth/Keys?app=${APP_NAME}`, { token });
	return find();
}

export async function setUpJellyfin(options: JellyfinSetupOptions): Promise<JellyfinSetupResult> {
	const baseUrl = options.url.replace(/\/+$/, '');
	const { username, password } = options;

	const info = await waitUntilReady(
		baseUrl,
		options.readyTimeoutMs ?? READY_TIMEOUT_MS,
		options.pollMs ?? READY_POLL_MS
	);
	if (!info) return { success: false, error: 'not-ready' };

	try {
		if (!info.StartupWizardCompleted) await completeStartupWizard(baseUrl, username, password);

		let session: { AccessToken?: string } | null;
		try {
			session = await call<{ AccessToken?: string }>(baseUrl, 'POST', '/Users/AuthenticateByName', {
				body: { Username: username, Pw: password }
			});
		} catch (error) {
			// Someone went through Jellyfin's wizard by hand: its login is theirs.
			if (error instanceof JellyfinRequestError && error.status === 401) {
				return { success: false, error: 'already-configured' };
			}
			throw error;
		}
		const token = session?.AccessToken;
		if (!token) return { success: false, error: 'failed', detail: 'Jellyfin gave no session' };

		const added = await addLibraries(baseUrl, token, options.folders);
		if (added > 0) await startScan(baseUrl, token);
		const apiKey = await createApiKey(baseUrl, token);
		if (!apiKey) return { success: false, error: 'failed', detail: 'Jellyfin gave no API key' };
		return { success: true, apiKey };
	} catch (error) {
		logger.warn({ err: error }, 'Jellyfin could not be set up automatically');
		return {
			success: false,
			error: 'failed',
			detail: error instanceof Error ? error.message : String(error)
		};
	}
}
