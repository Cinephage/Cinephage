import { describe, expect, it } from 'vitest';
import { COMPACT_PROFILE, BALANCED_PROFILE } from './profiles.js';
import { isUpgrade } from './scorer.js';
import { buildExistingAttrs } from './utils.js';

const release = 'The.Mummy.1999.720p.BluRay.x264-SPARKS';

describe('buildExistingAttrs with the labels of the quality backfill', () => {
	// What POST /api/library/backfill-quality writes for this release.
	const backfilled = {
		sceneName: release,
		relativePath: 'The Mummy (1999).mkv',
		quality: { resolution: '720p', source: 'Bluray', codec: 'x264' }
	};

	it('takes source and codec from the name instead', () => {
		const attrs = buildExistingAttrs(backfilled);
		expect(attrs).toMatchObject({ resolution: '720p', source: 'bluray', codec: 'h264' });
	});

	it.each([BALANCED_PROFILE, COMPACT_PROFILE])(
		'does not call the same release an upgrade of itself ($name)',
		(profile) => {
			const result = isUpgrade(release, release, profile, {
				existingAttrs: buildExistingAttrs(backfilled)
			});
			expect(result.improvement).toBe(0);
			expect(result.isUpgrade).toBe(false);
		}
	);

	it('still prefers stored canonical values to the name', () => {
		const attrs = buildExistingAttrs({
			relativePath: 'The Mummy (1999) 720p.mkv',
			quality: { resolution: '720p', source: 'webdl', codec: 'h265' }
		});
		expect(attrs).toMatchObject({ source: 'webdl', codec: 'h265' });
	});
});
