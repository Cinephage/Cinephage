/**
 * Indexer Access Types
 *
 * Defines the privacy/access levels for indexers.
 */

// =============================================================================
// ACCESS TYPE ENUM & TYPE
// =============================================================================

/**
 * Indexer access/privacy levels.
 * - public: No registration required, anyone can search
 * - semi-private: Registration required but open, usually API key auth
 * - private: Invite-only or paid, requires account with credentials
 */
export type IndexerAccessType = 'public' | 'semi-private' | 'private';

// =============================================================================
// ACCESS TYPE UTILITIES
// =============================================================================

/**
 * Check if an access type requires authentication
 */
export function requiresAuthentication(accessType: IndexerAccessType): boolean {
	return accessType !== 'public';
}
