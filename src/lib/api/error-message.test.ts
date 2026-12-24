import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { apiErrorMessage } from './error-message';

const schema = z.object({
	name: z.string(),
	limits: z.array(z.object({ days: z.number() })).optional()
});
const invalid = schema.safeParse({ limits: [{ days: 'x' }] }).error!;

describe('apiErrorMessage', () => {
	it('names the fields wherever the route puts them', () => {
		const details = invalid.flatten();
		for (const body of [
			{ error: 'Validation failed', context: { details } },
			{ error: 'Validation failed', details },
			{ error: 'Validation failed', details: details.fieldErrors }
		]) {
			expect(apiErrorMessage(body)).toMatch(/^name: .+; limits: .+/);
		}
	});

	it('reads Zod issues, with the whole path', () => {
		const message = apiErrorMessage({ error: 'Validation failed', details: invalid.issues });
		expect(message).toMatch(/^name: .+; limits\.0\.days: .+/);
		expect(
			apiErrorMessage({
				error: 'Validation failed',
				details: [{ path: 'fileId', message: 'Required' }, { message: 'No kind' }]
			})
		).toBe('fileId: Required; No kind');
	});

	it('adds a plain reason to the general message', () => {
		expect(apiErrorMessage({ error: 'Invalid request', details: 'No artist' })).toBe(
			'Invalid request: No artist'
		);
		expect(apiErrorMessage({ error: 'Unknown provider', details: 'Unknown provider: subz' })).toBe(
			'Unknown provider: subz'
		);
	});

	it('keeps the general message when there is nothing better', () => {
		expect(apiErrorMessage({ error: 'Not found' })).toBe('Not found');
		expect(apiErrorMessage({ message: 'Nope', details: { retry: true } })).toBe('Nope');
		expect(apiErrorMessage({ error: '', details: [] })).toBeNull();
	});

	it('includes what is wrong with the request as a whole', () => {
		const details = z.object({}).strict().safeParse({ extra: 1 }).error!.flatten();
		expect(apiErrorMessage({ error: 'Validation failed', details })).toContain('extra');
	});

	it('does not fill the screen', () => {
		const message = apiErrorMessage({ error: 'Failed', details: 'x'.repeat(5000) });
		expect(message!.length).toBeLessThanOrEqual(401);
	});
});
