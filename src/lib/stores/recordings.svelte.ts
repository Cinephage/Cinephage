/** The Live TV recordings, shared by the guide, the channel schedule and their own page. */

import { getRecordings } from '#lib/api/recordings.js';
import type { Recording, RecordingOverview } from '#lib/shared/recordings.js';

class RecordingsStore {
	overview = $state.raw<RecordingOverview | null>(null);

	private readonly byAiring = $derived(
		new Map(
			this.overview?.recordings.map((recording) => [
				`${recording.lineupItemId} ${recording.startTime}`,
				recording
			])
		)
	);

	async load(): Promise<void> {
		this.overview = await getRecordings();
	}

	/** The recording of what is on this channel at that time, planned or running. */
	pending(lineupItemId: string, startTime: string): Recording | null {
		const recording = this.byAiring.get(`${lineupItemId} ${startTime}`);
		return recording?.status === 'scheduled' || recording?.status === 'recording'
			? recording
			: null;
	}
}

export const recordings = new RecordingsStore();
