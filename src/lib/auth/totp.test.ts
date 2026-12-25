import { describe, expect, it } from 'vitest';
import { describeTotp, qrPath } from './totp.js';

describe('describeTotp', () => {
	it('names the entry after the username and spaces out the key', () => {
		expect(
			describeTotp(
				'otpauth://totp/Cinephage:me%40example.com?secret=ABCDEFGHIJ&issuer=Cinephage&digits=6',
				'jo hn'
			)
		).toEqual({
			uri: 'otpauth://totp/Cinephage:jo%20hn?secret=ABCDEFGHIJ&issuer=Cinephage&digits=6',
			key: 'ABCD EFGH IJ'
		});
	});
});

describe('qrPath', () => {
	it('draws the dark modules inside a margin', () => {
		const { size, path } = qrPath('otpauth://totp/x');

		expect(size).toBeGreaterThanOrEqual(25);
		// The top left finder pattern starts right after the margin.
		expect(path.startsWith('M2 2h1v1h-1z')).toBe(true);
		expect(path).not.toMatch(/M[01] /);
	});
});
