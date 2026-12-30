/** Playback context service singleton and public exports. */

import type { PlaybackContextOptions } from './types.js';
import { PlaybackContextError, PlaybackContextService } from './service.js';

export * from './types.js';
export * from './timeline.js';
export { PlaybackContextError, PlaybackContextService };

let instance: PlaybackContextService | null = null;

export function getPlaybackContextService(): PlaybackContextService {
	if (!instance) instance = new PlaybackContextService();
	return instance;
}

export function setPlaybackContextService(service: PlaybackContextService | null): void {
	if (instance && instance !== service) instance.dispose();
	instance = service;
}

export function createPlaybackContextService(
	options: PlaybackContextOptions = {}
): PlaybackContextService {
	return new PlaybackContextService(options);
}

export function playbackErrorResponse(error: unknown): Response {
	if (error instanceof PlaybackContextError) {
		return Response.json({ error: error.message, code: error.code }, { status: error.status });
	}
	return Response.json({ error: 'Internal Server Error', code: 'INTERNAL_ERROR' }, { status: 500 });
}
