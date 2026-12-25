import type { HandleServerError } from '@sveltejs/kit/hooks';
import { isAppError, ValidationError } from '#lib/errors/index.js';
import { logger } from '#lib/logging/index.js';
import { createSupportId } from '#lib/server/auth/session-helpers.js';

/** An address that leads nowhere: the error page has its own words for it. */
const NOT_FOUND = 'NOT_FOUND';

const handleError: HandleServerError = ({ kind, error, event }) => {
	const correlationId = event.locals.requestId ?? event.locals.correlationId ?? 'unknown';
	const supportId = event.locals.supportId ?? createSupportId();
	const requestLogger = event.locals.logger ?? logger;
	const context = {
		requestId: correlationId,
		correlationId,
		supportId,
		logDomain: 'http',
		method: event.request.method,
		path: event.url.pathname
	} as const;

	// `error(...)` thrown by a route, an unknown address and refused input all
	// come through here too, as `{ status, message }`. They are routine request
	// outcomes, not failures - log at info and keep the message; only >=500
	// stays on the uncaught-exception path.
	if (kind !== 'unknown' && error.status < 500) {
		requestLogger.info({ ...context, status: error.status }, 'Expected HTTP error');
		const code = kind === 'framework' && error.status === 404 ? NOT_FOUND : 'HTTP_ERROR';
		return { message: error.message, code: (kind === 'app' && error.code) || code, supportId };
	}

	// Refused input and what does not exist: our own classes, thrown on purpose.
	if (isAppError(error) && error.statusCode < 500) {
		requestLogger.info(
			{ ...context, status: error.statusCode, error: error.message },
			'Request refused'
		);
	} else {
		requestLogger.error({ err: error, ...context }, 'Uncaught exception');
	}

	if (isAppError(error)) {
		return {
			status: error.statusCode,
			message: error.message,
			code: error.code,
			supportId,
			// Which field was refused, and why. The rest of the context is for the logs.
			...(error instanceof ValidationError &&
				error.context?.details !== undefined && {
					context: { details: error.context.details }
				})
		};
	}

	// An internal failure: its raw message can carry paths, SQL, or upstream
	// URLs - keep it in the logs and return a generic one.
	return {
		message: 'An unexpected error occurred',
		code: 'INTERNAL_ERROR',
		supportId
	};
};

export { handleError };
