import { describe, expect, it } from 'vitest';

import { redactUrl } from '#lib/server/utils/urlSecurity.js';
import { musicGrabService } from './MusicGrabService.js';

describe('MusicGrabService release choice', () => {
	it('matches the redacted guid that the search response showed', () => {
		const guid = 'https://indexer.example/api?t=get&id=abc&apikey=SECRET';
		const service = musicGrabService as unknown as {
			choose: (candidates: { guid: string }[], releaseGuid: string) => { guid: string } | null;
		};

		expect(service.choose([{ guid }], redactUrl(guid))).toEqual({ guid });
	});
});
