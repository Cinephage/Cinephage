/**
 * Number-slot bookkeeping shared by the lineup service and configuration
 * restore.
 *
 * Both callers already run inside a `db.transaction`; every write here goes
 * through the caller's transaction handle so a failed restore cannot leave
 * parked numbers behind, and so the helpers stay correct if the driver ever
 * stops sharing one connection.
 */
import { sql, type SQL } from 'drizzle-orm';

/** The slice of a drizzle transaction these helpers need. */
export interface LineupStatementRunner {
	run(query: SQL): unknown;
}

/**
 * Vacate number slots inside the caller's transaction.
 *
 * SQLite checks the unique index row by row, so swapping two numbers needs the
 * rows parked somewhere free first. Values descend from MAX_SAFE_INTEGER, the
 * top of the range the insert/update triggers accept.
 */
export function parkLineupNumbers(
	tx: LineupStatementRunner,
	ids: string[],
	reserved: Iterable<number>
): void {
	const used = new Set(reserved);
	let temporary = Number.MAX_SAFE_INTEGER;
	for (const id of ids) {
		while (used.has(temporary)) temporary--;
		tx.run(sql`UPDATE channel_lineup_items SET channel_number = ${temporary} WHERE id = ${id}`);
		temporary--;
	}
}

/** Rewrite `position` to follow `channel_number` for the whole lineup. */
export function sortLineupPositions(tx: LineupStatementRunner): void {
	tx.run(sql`
		WITH ordered AS (
			SELECT id, ROW_NUMBER() OVER (ORDER BY channel_number) AS position
			FROM channel_lineup_items
		)
		UPDATE channel_lineup_items AS item
		SET position = ordered.position
		FROM ordered
		WHERE item.id = ordered.id AND item.position != ordered.position
	`);
}
