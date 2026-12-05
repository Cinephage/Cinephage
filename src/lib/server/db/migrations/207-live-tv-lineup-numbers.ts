/** Assigns and enforces unique Live TV lineup numbers without rewriting channel IDs. */

import { tableExists, type MigrationDefinition } from '../migration-helpers.js';
import { assignLineupNumbers } from '#lib/livetv/channel-number.js';

export const migration_v207: MigrationDefinition = {
	version: 207,
	name: 'live_tv_lineup_numbers',
	apply(sqlite) {
		// Synthetic legacy databases can predate both Live TV tables.
		if (!tableExists(sqlite, 'channel_lineup_items') || !tableExists(sqlite, 'livetv_channels')) {
			return;
		}
		const rows = sqlite
			.prepare<
				[],
				{ id: string; channelNumber: unknown; providerNumber: string | null; position: number }
			>(
				`SELECT item.id, item.channel_number AS channelNumber, channel.number AS providerNumber,
					item.position
				FROM channel_lineup_items AS item
				LEFT JOIN livetv_channels AS channel ON channel.id = item.channel_id
				ORDER BY item.position, item.id`
			)
			.all();
		const numbers = assignLineupNumbers(rows);
		const ordered = rows
			.map((row, index) => ({ row, number: numbers[index] }))
			.sort((a, b) => a.number - b.number);
		const update = sqlite.prepare(
			'UPDATE channel_lineup_items SET channel_number = ?, position = ? WHERE id = ?'
		);
		for (const [index, { row, number }] of ordered.entries()) {
			const position = index + 1;
			if (row.channelNumber !== number || row.position !== position) {
				update.run(number, position, row.id);
			}
		}

		sqlite.exec(`
			CREATE UNIQUE INDEX IF NOT EXISTS idx_lineup_channel_number
			ON channel_lineup_items (channel_number);

			CREATE TRIGGER IF NOT EXISTS lineup_channel_number_insert
			BEFORE INSERT ON channel_lineup_items
			WHEN typeof(NEW.channel_number) != 'integer'
				OR NEW.channel_number NOT BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER}
			BEGIN
				SELECT RAISE(ABORT, 'Invalid Live TV channel number');
			END;

			CREATE TRIGGER IF NOT EXISTS lineup_channel_number_update
			BEFORE UPDATE OF channel_number ON channel_lineup_items
			WHEN typeof(NEW.channel_number) != 'integer'
				OR NEW.channel_number NOT BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER}
			BEGIN
				SELECT RAISE(ABORT, 'Invalid Live TV channel number');
			END;
		`);
	}
};
