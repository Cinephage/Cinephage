import { describe, expect, it } from 'vitest';
import { originGrabReason, resolveGrabReason } from './grab-reason.js';

describe('resolveGrabReason', () => {
	it('keeps the reason the search named, whatever the release turns out to be', () => {
		expect(resolveGrabReason({ grabReason: 'cutoff_unmet', isAutomatic: true }, true)).toBe(
			'cutoff_unmet'
		);
		expect(resolveGrabReason({ grabReason: 'manual', isAutomatic: true }, false)).toBe('manual');
	});

	it('takes manual and pushed grabs from their origin', () => {
		expect(resolveGrabReason({ isAutomatic: false }, true)).toBe('manual');
		expect(resolveGrabReason({ isAutomatic: true, source: 'arr_push' }, true)).toBe('arr_push');
	});

	it('tells missing from upgrade for an automatic grab without a reason', () => {
		expect(originGrabReason({ isAutomatic: true })).toBeUndefined();
		expect(resolveGrabReason({ isAutomatic: true }, false)).toBe('missing');
		expect(resolveGrabReason({ isAutomatic: true }, true)).toBe('upgrade');
	});
});
