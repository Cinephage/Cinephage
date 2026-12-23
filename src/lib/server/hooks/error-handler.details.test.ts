import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { RequestEvent } from '@sveltejs/kit';
import { apiErrorMessage } from '#lib/api/error-message.js';
import { ValidationError } from '#lib/errors/index.js';
import { parseBody } from '#lib/server/api/validate.js';
import { handleError } from './error-handler.js';

const request = () =>
	new Request('http://localhost/api/things', {
		method: 'POST',
		body: JSON.stringify({ days: -5 })
	});
const event = {
	locals: { requestId: 'req-1', supportId: 'support-1', logger: { info: vi.fn(), error: vi.fn() } },
	request: request(),
	url: new URL('http://localhost/api/things')
} as unknown as RequestEvent;

const answer = (error: unknown) =>
	handleError({ kind: 'unknown', error, event } as Parameters<typeof handleError>[0]);

describe('handleError, refused input', () => {
	it('tells the client which field was refused, and why', async () => {
		const error = await parseBody(request(), z.object({ days: z.number().min(1) })).catch((e) => e);
		const body = await answer(error);
		expect(body).toMatchObject({ status: 400, message: 'Validation failed' });
		expect(apiErrorMessage(body!)).toMatch(/^days: .+/);
	});

	it('keeps the rest of the context to itself', async () => {
		const body = await answer(new ValidationError('Invalid path', { path: '/srv/private' }));
		expect(JSON.stringify(body)).not.toContain('/srv/private');
	});
});
