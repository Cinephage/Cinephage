import { describe, expect, it } from 'vitest';
import * as m from '#lib/paraglide/messages.js';
import { getResponseErrorMessage } from './http.js';

describe('getResponseErrorMessage', () => {
	it('does not treat plain-string errors containing "original" as CSRF errors', () => {
		expect(getResponseErrorMessage('Could not connect to original server', 'fallback')).toBe(
			'Could not connect to original server'
		);
	});

	it('maps CSRF and forbidden origin strings to the CSRF message', () => {
		expect(getResponseErrorMessage('Forbidden origin', 'fallback')).toBe(m.errors_http_csrf());
		expect(getResponseErrorMessage('Cross-site request blocked', 'fallback')).toBe(
			m.errors_http_csrf()
		);
		expect(getResponseErrorMessage('CSRF token mismatch', 'fallback')).toBe(m.errors_http_csrf());
	});

	it('keeps object payload origin handling consistent', () => {
		expect(getResponseErrorMessage({ error: 'Unknown origin server' }, 'fallback')).toBe(
			'Unknown origin server'
		);
		expect(getResponseErrorMessage({ error: 'Origin forbidden' }, 'fallback')).toBe(
			m.errors_http_csrf()
		);
	});
});
