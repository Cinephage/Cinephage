/** Tests provider number parsing and the shared Live TV numbering fallback. */

import { describe, it, expect } from 'vitest';
import {
	channelNumberOrNull,
	parseProviderChannelNumber,
	resolveChannelNumber
} from './channel-number.js';

describe('parseProviderChannelNumber', () => {
	it('reads the leading digits of a provider number', () => {
		expect(parseProviderChannelNumber('101')).toBe(101);
		expect(parseProviderChannelNumber(' 42 ')).toBe(42);
		expect(parseProviderChannelNumber('12 HD')).toBe(12);
	});

	it('answers null when there is no number to read', () => {
		expect(parseProviderChannelNumber(null)).toBeNull();
		expect(parseProviderChannelNumber(undefined)).toBeNull();
		expect(parseProviderChannelNumber('')).toBeNull();
		expect(parseProviderChannelNumber('N/A')).toBeNull();
		expect(parseProviderChannelNumber('HD')).toBeNull();
		expect(parseProviderChannelNumber('12345678-1234-1234-1234-123456789012')).toBeNull();
	});
});

describe('channelNumberOrNull', () => {
	it('is null when the channel has no number anyone chose', () => {
		expect(
			channelNumberOrNull({ channelNumber: null, providerNumber: null, position: 37 })
		).toBeNull();
		expect(
			channelNumberOrNull({ channelNumber: null, providerNumber: 'n/a', position: 3 })
		).toBeNull();
	});

	it("answers the user's number, else the provider's", () => {
		expect(channelNumberOrNull({ channelNumber: 7, providerNumber: '101', position: 3 })).toBe(7);
		expect(channelNumberOrNull({ channelNumber: null, providerNumber: '101', position: 3 })).toBe(
			101
		);
	});
});

describe('resolveChannelNumber', () => {
	it("prefers the user's own number", () => {
		expect(resolveChannelNumber({ channelNumber: 7, providerNumber: '101', position: 3 })).toBe(7);
	});

	it("falls back to the provider's number before the slot", () => {
		// This was the bug: a provider-numbered channel showed its row index.
		expect(resolveChannelNumber({ channelNumber: null, providerNumber: '101', position: 37 })).toBe(
			101
		);
	});

	it('falls back to the slot when neither number exists', () => {
		expect(resolveChannelNumber({ channelNumber: null, providerNumber: null, position: 37 })).toBe(
			37
		);
		expect(
			resolveChannelNumber({ channelNumber: null, providerNumber: 'not a number', position: 5 })
		).toBe(5);
	});

	it('treats an explicit 0 as a real number', () => {
		expect(resolveChannelNumber({ channelNumber: 0, providerNumber: '9', position: 4 })).toBe(0);
	});
});
