import { describe, expect, it, vi } from 'vitest';
import type { RequestEvent } from '@sveltejs/kit';
import { ValidationError } from '#lib/errors/index.js';
import { handleError } from './error-handler.js';

const log = { info: vi.fn(), error: vi.fn() };
const event = {
	locals: { requestId: 'req-1', supportId: 'support-1', logger: log },
	request: new Request('http://localhost/library/movie/none'),
	url: new URL('http://localhost/library/movie/none')
} as unknown as RequestEvent;

type Caught = Omit<Parameters<typeof handleError>[0], 'event'>;

function handle(caught: Caught) {
	log.info.mockClear();
	log.error.mockClear();
	return handleError({ ...caught, event } as Parameters<typeof handleError>[0]);
}

describe('handleError', () => {
	it('keeps the message of an error thrown by a route', () => {
		const body = { status: 404, message: 'Movie not found in library' };
		expect(handle({ kind: 'app', error: body } as Caught)).toEqual({
			message: 'Movie not found in library',
			code: 'HTTP_ERROR',
			supportId: 'support-1'
		});
		expect(log.error).not.toHaveBeenCalled();
		expect(log.info).toHaveBeenCalledOnce();
	});

	it('keeps the code a route gave to its error', () => {
		const body = { status: 409, message: 'Already there', code: 'DUPLICATE' };
		expect(handle({ kind: 'app', error: body } as Caught)).toMatchObject({ code: 'DUPLICATE' });
	});

	it('does not take an unknown address for a crash', () => {
		const error = { status: 404, message: 'Not Found' };
		expect(handle({ kind: 'framework', error })).toMatchObject({
			message: 'Not Found',
			code: 'NOT_FOUND'
		});
		expect(log.error).not.toHaveBeenCalled();
	});

	it('hides what a failure says, and logs it', () => {
		const error = new Error('SQLITE_CORRUPT at /data/cinephage.db');
		expect(handle({ kind: 'unknown', error })).toEqual({
			message: 'An unexpected error occurred',
			code: 'INTERNAL_ERROR',
			supportId: 'support-1'
		});
		expect(log.error).toHaveBeenCalledWith(
			expect.objectContaining({ err: error }),
			'Uncaught exception'
		);

		const upstream = { status: 502, message: 'http://user:secret@tracker failed' };
		expect(handle({ kind: 'app', error: upstream } as Caught)).toMatchObject({
			message: 'An unexpected error occurred'
		});
	});

	it('answers our own error classes with their status', () => {
		const error = new ValidationError('Bad name');
		expect(handle({ kind: 'unknown', error })).toMatchObject({
			status: error.statusCode,
			message: 'Bad name'
		});
		expect(log.error).not.toHaveBeenCalled();
		expect(log.info).toHaveBeenCalledOnce();
	});
});
