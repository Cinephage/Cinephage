/**
 * Authentication Types
 *
 * Defines authentication methods and configurations for indexers.
 * Supports cookie, API key, form-based, passkey, and no-auth modes.
 */

// =============================================================================
// AUTH METHOD ENUM & TYPE
// =============================================================================

/**
 * Supported authentication methods for indexers.
 * - none: Public indexer, no authentication required
 * - cookie: Browser cookie string authentication
 * - apikey: API key (in header or URL parameter)
 * - form: Username/password form login
 * - passkey: Passkey embedded in download URLs
 * - basic: HTTP Basic authentication
 */
export type AuthMethod = 'none' | 'cookie' | 'apikey' | 'form' | 'passkey' | 'basic';

// =============================================================================
// AUTH DEFINITION CONFIGS (for indexer definitions)
// =============================================================================

/**
 * Definition-level auth config base
 * These describe what fields an indexer uses for auth, not the actual values.
 */
export interface DefinitionAuthConfigBase {
	method: AuthMethod;
}

/**
 * Definition-level cookie auth config
 */
export interface DefinitionCookieAuthConfig extends DefinitionAuthConfigBase {
	method: 'cookie';
	/** Setting field name that holds the cookie value */
	cookieSelector?: string;
	/** Required cookies for validation */
	requiredCookies?: string[];
}

/**
 * Definition-level API key auth config
 */
export interface DefinitionApiKeyAuthConfig extends DefinitionAuthConfigBase {
	method: 'apikey';
	/** Setting field name that holds the API key */
	keyName?: string;
	/** Where to place the API key */
	placement?: 'header' | 'query' | 'body';
	/** Header/query param name */
	paramName?: string;
}

/**
 * Definition-level passkey auth config
 */
export interface DefinitionPasskeyAuthConfig extends DefinitionAuthConfigBase {
	method: 'passkey';
	/** Setting field name that holds the passkey */
	passkeyParam?: string;
}

/**
 * Definition-level form auth config
 */
export interface DefinitionFormAuthConfig extends DefinitionAuthConfigBase {
	method: 'form';
	/** Login path */
	loginPath?: string;
	/** Form field name for username */
	usernameField?: string;
	/** Form field name for password */
	passwordField?: string;
	/** Test path to verify login */
	testPath?: string;
	/** Success selector for login verification */
	successSelector?: string;
}

/**
 * Definition-level auth config (union)
 */
export type DefinitionAuthConfig =
	| { method: 'none' }
	| DefinitionCookieAuthConfig
	| DefinitionApiKeyAuthConfig
	| DefinitionPasskeyAuthConfig
	| DefinitionFormAuthConfig
	| { method: 'basic' };

// =============================================================================
// AUTH RESULT TYPES
// =============================================================================

/**
 * Result of an authentication attempt
 */
export interface AuthResult {
	/** Whether authentication succeeded */
	success: boolean;
	/** Cookies to use for subsequent requests */
	cookies?: Record<string, string>;
	/** Headers to use for subsequent requests */
	headers?: Record<string, string>;
	/** Error message if authentication failed */
	error?: string;
	/** Error type for programmatic handling */
	errorType?: 'invalid_credentials' | 'captcha_required' | 'rate_limited' | 'network' | 'unknown';
	/** Retry after (seconds) if rate limited */
	retryAfter?: number;
}

// =============================================================================
// TYPE GUARDS
// =============================================================================

/**
 * Check if an auth method requires credentials
 */
export function requiresCredentials(method: AuthMethod): boolean {
	return method !== 'none';
}
