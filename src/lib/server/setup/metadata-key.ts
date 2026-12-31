/** Checks a TMDB key against TMDB itself, before it is saved. */

const TMDB_CONFIGURATION_URL = 'https://api.themoviedb.org/3/configuration';

export type MetadataKeyResult = 'valid' | 'refused' | 'unreachable';

export async function checkMetadataKey(apiKey: string): Promise<MetadataKeyResult> {
	try {
		const response = await fetch(
			`${TMDB_CONFIGURATION_URL}?${new URLSearchParams({ api_key: apiKey })}`,
			{ signal: AbortSignal.timeout(10_000) }
		);
		if (response.ok) return 'valid';
		return response.status === 401 ? 'refused' : 'unreachable';
	} catch {
		return 'unreachable';
	}
}
