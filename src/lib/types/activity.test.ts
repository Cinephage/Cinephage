import { describe, expect, it } from 'vitest';
import { RELEASE_FAULT_MESSAGES } from '#lib/server/downloadClients/import/release-fault.js';
import { isImportFailedActivity } from './activity';

describe('isImportFailedActivity', () => {
	// The queue's retry relies on this too: a failure that is not recognised as
	// one of the import downloads the release again.
	it.each(Object.values(RELEASE_FAULT_MESSAGES))('recognises "%s"', (reason) => {
		const activity = { status: 'failed' as const, completedAt: null, statusReason: reason };
		expect(isImportFailedActivity(activity)).toBe(true);
		expect(isImportFailedActivity({ ...activity, statusReason: `${reason} - blocklisted` })).toBe(
			true
		);
	});

	it('does not claim a failure of the download client', () => {
		expect(
			isImportFailedActivity({
				status: 'failed',
				completedAt: null,
				statusReason: 'Unpacking failed'
			})
		).toBe(false);
	});
});
