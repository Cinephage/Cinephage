import { describe, expect, it } from 'vitest';
import { PlaybackSessionStore } from './session-store.js';

function store(): PlaybackSessionStore {
	return new PlaybackSessionStore();
}

function create(instance: PlaybackSessionStore): string {
	return instance.createSession({
		mediaType: 'movie',
		tmdbId: 1,
		entryUrl: 'https://example.com/video.mp4',
		sourceType: 'mp4',
		requestHeaders: {},
		attempts: []
	}).token;
}

describe('PlaybackSessionStore.getResource', () => {
	it('does not resolve prototype keys as resources', () => {
		const instance = store();
		try {
			const token = create(instance);
			expect(instance.getResource(token, '__proto__')).toBeNull();
			expect(instance.getResource(token, 'constructor')).toBeNull();
			expect(instance.getResource(token, 'toString')).toBeNull();
		} finally {
			instance.destroy();
		}
	});

	it('still resolves a registered resource', () => {
		const instance = store();
		try {
			const token = create(instance);
			const resource = instance.registerResource(
				token,
				'https://example.com/segment.ts',
				'segment',
				'ts'
			);
			expect(resource).not.toBeNull();
			expect(instance.getResource(token, resource!.id)).toBe(resource);
		} finally {
			instance.destroy();
		}
	});
});
