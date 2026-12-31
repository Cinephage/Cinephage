import type { MigrationDefinition } from '../migration-helpers.js';
import { columnExists, ensureColumn, tableExists } from '../migration-helpers.js';
import { grabReasonFromTaskType } from '#lib/types/grab-reason.js';

/**
 * Version 236: why a release was grabbed.
 *
 * - `grab_reason` on download_queue, download_history and pending_releases
 *   (a delay profile may hold a release long after the search that found it)
 * - `is_upgrade` on download_history, which never recorded it
 *
 * Existing rows are filled in only where the link is exact: a queue row from the
 * search attempt that names it, a history row from the queue row it was written
 * for. Everything else stays NULL.
 */
export const migration_v236: MigrationDefinition = {
	version: 236,
	name: 'grab_reason',
	apply: (sqlite) => {
		for (const table of ['download_queue', 'download_history', 'pending_releases']) {
			if (tableExists(sqlite, table)) {
				ensureColumn(sqlite, table, 'grab_reason', '"grab_reason" text');
			}
		}
		if (tableExists(sqlite, 'download_history')) {
			ensureColumn(sqlite, 'download_history', 'is_upgrade', '"is_upgrade" integer DEFAULT 0');
		}

		if (!tableExists(sqlite, 'download_queue')) return;

		if (
			tableExists(sqlite, 'monitoring_history') &&
			columnExists(sqlite, 'monitoring_history', 'queue_item_id')
		) {
			const attempts = sqlite
				.prepare(
					`SELECT queue_item_id AS queueId, task_type AS taskType
					 FROM monitoring_history
					 WHERE queue_item_id IS NOT NULL AND status = 'grabbed'
					 ORDER BY executed_at`
				)
				.all() as { queueId: string; taskType: string }[];
			const setReason = sqlite.prepare(
				'UPDATE download_queue SET grab_reason = ? WHERE id = ? AND grab_reason IS NULL'
			);
			for (const { queueId, taskType } of attempts) {
				const reason = grabReasonFromTaskType(taskType);
				if (reason) setReason.run(reason, queueId);
			}
		}

		if (!tableExists(sqlite, 'download_history')) return;

		// A history row takes its download id and grab time from its queue row.
		const queueRows = sqlite
			.prepare(
				`SELECT download_id AS downloadId, added_at AS addedAt,
				        grab_reason AS reason, is_upgrade AS isUpgrade
				 FROM download_queue
				 WHERE added_at IS NOT NULL AND (grab_reason IS NOT NULL OR is_upgrade = 1)`
			)
			.all() as {
			downloadId: string;
			addedAt: string;
			reason: string | null;
			isUpgrade: number | null;
		}[];
		if (queueRows.length === 0) return;
		const byGrab = new Map(queueRows.map((row) => [`${row.downloadId}|${row.addedAt}`, row]));

		const historyRows = sqlite
			.prepare(
				`SELECT id, download_id AS downloadId, grabbed_at AS grabbedAt
				 FROM download_history
				 WHERE grab_reason IS NULL AND download_id IS NOT NULL AND grabbed_at IS NOT NULL`
			)
			.all() as { id: string; downloadId: string; grabbedAt: string }[];
		const setHistory = sqlite.prepare(
			'UPDATE download_history SET grab_reason = ?, is_upgrade = ? WHERE id = ?'
		);
		for (const row of historyRows) {
			const queue = byGrab.get(`${row.downloadId}|${row.grabbedAt}`);
			if (queue) setHistory.run(queue.reason, queue.isUpgrade ? 1 : 0, row.id);
		}
	}
};
