/**
 * The terminal message once the import budget is spent. It keeps the last
 * reason still on the row: "Import failed after 11 attempts" alone tells the
 * user nothing about what to fix.
 */
export function maxAttemptsMessage(attempts: number, lastError: string | null | undefined): string {
	const base = `Import failed after ${attempts} attempts`;
	const reason = lastError?.trim();
	if (!reason || reason.startsWith('Import failed after ')) return base;
	return `${base}: ${reason}`;
}
