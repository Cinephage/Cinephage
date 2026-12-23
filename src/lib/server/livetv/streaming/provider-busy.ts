import { ExternalServiceError } from '#lib/errors/index.js';

/**
 * The provider takes no more requests for now and said until when. It would
 * answer the same for its other channels: this one may well work.
 */
export class ProviderBusyError extends ExternalServiceError {
	constructor(
		service: string,
		readonly retryAfterMs: number
	) {
		super(service, `Too many requests, try again in ${Math.ceil(retryAfterMs / 1000)} s`, 429);
	}
}
