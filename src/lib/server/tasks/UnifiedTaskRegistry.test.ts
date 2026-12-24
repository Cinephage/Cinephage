import { describe, it, expect } from 'vitest';
import {
	getMaintenanceTasks,
	getPlayerTasks,
	getScheduledTasks,
	getUnifiedTaskById,
	getUnifiedTasksByCategory,
	isScheduledTask,
	isScheduledTaskDefinition,
	UNIFIED_TASK_DEFINITIONS
} from './UnifiedTaskRegistry.js';

describe('UnifiedTaskRegistry', () => {
	it('exposes the original-language-backfill maintenance task', () => {
		const task = getUnifiedTaskById('original-language-backfill');

		expect(task).toBeDefined();
		expect(task!.category).toBe('maintenance');
		expect(task!.runEndpoint).toBe('/api/monitoring/search/original-language-backfill');
		expect(task!.name).toBe('Original Language Backfill');
	});

	it('lists the task among maintenance tasks and all definitions', () => {
		expect(getMaintenanceTasks().some((t) => t.id === 'original-language-backfill')).toBe(true);
		expect(UNIFIED_TASK_DEFINITIONS.some((t) => t.id === 'original-language-backfill')).toBe(true);
	});

	it('does not confuse it with the metadata-refresh task', () => {
		const metadataRefresh = getUnifiedTaskById('metadata-refresh');
		expect(metadataRefresh!.runEndpoint).toBe('/api/monitoring/search/metadata-refresh');
	});

	it('registers the trickplay preview backfill as a scheduled media player task', () => {
		const task = getUnifiedTaskById('generate-trickplay');
		expect(task).toBeDefined();
		expect(task!.category).toBe('player');
		expect(task!.runEndpoint).toBe('/api/monitoring/search/generate-trickplay');
		expect(task!.intervalKey).toBe('trickplay_generate_interval_hours');
		expect(task!.defaultIntervalHours).toBe(24);
		expect(task!.minIntervalHours).toBe(1);
		expect(task!.intervalEditable).toBe(true);
		expect(isScheduledTaskDefinition(task!)).toBe(true);
		expect(isScheduledTask('generate-trickplay')).toBe(true);
		expect(getPlayerTasks().some((t) => t.id === 'generate-trickplay')).toBe(true);
		expect(getScheduledTasks().some((t) => t.id === 'generate-trickplay')).toBe(true);
		expect(getMaintenanceTasks().some((t) => t.id === 'generate-trickplay')).toBe(false);
	});

	it('fetches the broadcast times every day', () => {
		const task = getUnifiedTaskById('series-airtime-backfill');
		expect(task!.runEndpoint).toBe('/api/monitoring/search/series-airtime-backfill');
		expect(task!.defaultIntervalHours).toBe(24);
		expect(task!.intervalEditable).toBe(true);
		expect(isScheduledTask('series-airtime-backfill')).toBe(true);
		expect(getMaintenanceTasks().some((t) => t.id === 'series-airtime-backfill')).toBe(false);
	});

	it('keeps manual tasks unscheduled', () => {
		expect(isScheduledTask('library-scan')).toBe(false);
		expect(isScheduledTask('generate-trickplay')).toBe(true);
		expect(isScheduledTask('not-a-task')).toBe(false);
	});

	it('keeps each section homogeneous on scheduled vs manual', () => {
		// The Tasks page picks a table layout per section, so a section must
		// not mix interval-scheduled rows with manual rows.
		for (const category of ['scheduled', 'maintenance', 'player'] as const) {
			const scheduledFlags = new Set(
				getUnifiedTasksByCategory(category).map((task) => isScheduledTaskDefinition(task))
			);
			expect(scheduledFlags.size, `${category} section mixes scheduled and manual tasks`).toBe(1);
		}
	});
});
