/** Thrown when a site gives no answer, which is not the same as knowing nothing. */
export class ProviderUnavailableError extends Error {
	constructor(
		message: string,
		/** How long to leave the site alone. */
		readonly restMs: number
	) {
		super(message);
		this.name = 'ProviderUnavailableError';
	}
}

const OUTAGE_REST_MS = 10 * 60 * 1000;
const RATE_LIMIT_REST_MS = 60 * 1000;

/** The JSON that a search answers with. */
export async function readSearchAnswer<T>(
	provider: string,
	request: Promise<Response>
): Promise<T> {
	let response: Response;
	try {
		response = await request;
		if (response.ok) return (await response.json()) as T;
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		throw new ProviderUnavailableError(`${provider}: ${reason}`, OUTAGE_REST_MS);
	}
	throw new ProviderUnavailableError(
		`${provider} returned ${response.status}`,
		response.status === 429 ? RATE_LIMIT_REST_MS : OUTAGE_REST_MS
	);
}
