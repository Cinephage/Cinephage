// See https://svelte.dev/docs/kit/types#app.d.ts
// for information about these interfaces

declare global {
	namespace App {
		interface Error {
			message: string;
			code?: string;
			supportId?: string;
			/** What is wrong with refused input, as flattened Zod errors. */
			context?: { details: unknown };
		}
		interface Locals {
			/** Unique identifier for request tracing */
			correlationId: string;
			/** Canonical request identifier for structured logs */
			requestId: string;
			/** Safe user-facing identifier for support/debugging */
			supportId: string;
			/** Request-scoped logger */
			logger: import('#lib/logging/index.js').AppLogger;
			/** Current authenticated user, typed by Better Auth inference (null if not logged in) */
			user: import('#lib/server/auth/auth.js').AuthSessionUser | null;
			/** Current session, typed by Better Auth inference (null if not logged in) */
			session: import('#lib/server/auth/auth.js').AuthSessionRecord | null;
			/** Device row resolved from x-cinephage-device for this request, if any */
			device?: import('#lib/server/db/schema.js').DeviceRecord | null;
			/** API key used for authentication (null if not using API key) */
			apiKey: string | null;
			/** API key permissions if authenticated via API key (null otherwise) */
			apiKeyPermissions: Record<string, string[]> | null;
			/** Row id of the API key used for authentication (null if not using one) */
			apiKeyId: string | null;
			/** Owner of the API key used for authentication (null if not using one) */
			apiKeyOwnerId: string | null;
			/** True when a signed player play token authorised a live TV stream request */
			livePlayToken?: boolean;
			/** Play-session id for a live play-token request (per-session rate limit key) */
			livePlayTokenSessionId?: string;
		}
		// interface PageData {}
		interface PageState {
			supportId?: string;
			/** The music detail page this history entry was opened from. */
			backTo?: 'artist' | 'album';
		}
		// interface Platform {}
	}
}

export {};
