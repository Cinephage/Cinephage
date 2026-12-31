/**
 * What the one-command installer put beside Cinephage.
 *
 * The installer writes `stack.json` in the config volume with the address and
 * generated login of each program it started, so the setup assistant can
 * connect them without asking the user for anything. An install made any other
 * way has no such file.
 */

import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { createChildLogger } from '#lib/logging/index.js';

const logger = createChildLogger({ module: 'SetupStackFile', logDomain: 'system' });

const portSchema = z.number().int().min(1).max(65535);

export const stackFileSchema = z.object({
	version: z.literal(1),
	/** The media folder as Cinephage sees it. */
	mediaRoot: z.string().startsWith('/'),
	downloadClient: z
		.object({
			implementation: z.enum(['qbittorrent', 'transmission', 'deluge', 'sabnzbd', 'nzbget']),
			name: z.string().min(1).max(20),
			host: z.string().min(1),
			port: portSchema,
			webPort: portSchema,
			username: z.string().nullish(),
			password: z.string().min(1),
			/** Only when the program sees its downloads under another path than Cinephage. */
			downloadPathLocal: z.string().nullish(),
			downloadPathRemote: z.string().nullish()
		})
		.nullish(),
	mediaServer: z
		.object({
			serverType: z.enum(['jellyfin', 'plex', 'emby']),
			name: z.string().min(1).max(20),
			url: z.string().url(),
			webPort: portSchema,
			username: z.string().nullish(),
			password: z.string().nullish()
		})
		.nullish()
});

export type StackFile = z.infer<typeof stackFileSchema>;

export function resolveStackFilePath(): string {
	return join(dirname(process.env.DATA_DIR || 'data'), 'stack.json');
}

export async function readStackFile(): Promise<StackFile | null> {
	let raw: string;
	try {
		raw = await readFile(resolveStackFilePath(), 'utf8');
	} catch {
		return null;
	}
	try {
		return stackFileSchema.parse(JSON.parse(raw));
	} catch (error) {
		logger.warn({ err: error }, 'The installer file stack.json could not be read; ignoring it');
		return null;
	}
}
