import { describe, expect, it } from 'vitest';
import { isSafeExternalUrl, safeExternalUrl } from './url-safety.js';

describe('safeExternalUrl', () => {
	it('keeps same-origin relative paths and fragments', () => {
		expect(safeExternalUrl('/library/movies')).toBe('/library/movies');
		expect(safeExternalUrl('#section')).toBe('#section');
	});

	it('rejects protocol-relative redirects', () => {
		expect(safeExternalUrl('//evil.example/phish')).toBeNull();
		expect(isSafeExternalUrl('//evil.example/phish')).toBe(false);
	});

	it('rejects executable schemes', () => {
		expect(safeExternalUrl('javascript:alert(1)')).toBeNull();
		expect(safeExternalUrl('data:text/html,<script>alert(1)</script>')).toBeNull();
	});

	it('accepts http, https, magnet and mailto', () => {
		expect(safeExternalUrl('https://example.com/a')).toBe('https://example.com/a');
		expect(safeExternalUrl('magnet:?xt=urn:btih:abc')).toBe('magnet:?xt=urn:btih:abc');
		expect(safeExternalUrl('mailto:a@b.example')).toBe('mailto:a@b.example');
	});
});
