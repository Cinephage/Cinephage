/**
 * Shared types for the storage domain.
 * Used by ReconciliationService (Phase 2) and InsightsService (Phase 3).
 */

/**
 * Result of a reconciliation run. Returned by ReconciliationService.reconcile()
 * for logging and (future) UI display.
 */
export interface ReconcileResult {
	itemsUpserted: number;
	itemsInserted: number;
	itemsUpdated: number;
	itemsDeleted: number;
	linksUpserted: number;
	errorCount: number;
	durationMs: number;
	skipped: boolean;
}
