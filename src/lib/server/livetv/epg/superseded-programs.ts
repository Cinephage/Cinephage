/** Finds stored programmes that a newer guide replaced with others. */

interface TimeSlot {
	externalChannelId: string;
	startTime: string;
	endTime: string;
}

/** Guides often let two programmes overlap by a few minutes: that is no conflict. */
const TOLERATED_OVERLAP_MS = 10 * 60 * 1000;

function conflicts(a: { start: number; end: number }, b: { start: number; end: number }): boolean {
	const overlap = Math.min(a.end, b.end) - Math.max(a.start, b.start);
	if (overlap <= 0) return false;
	const shorter = Math.min(a.end - a.start, b.end - b.start);
	return overlap > TOLERATED_OVERLAP_MS || overlap > shorter / 2;
}

/**
 * Stored programmes are keyed by channel and start time, so one that moved is
 * stored a second time and its first slot stays behind. Returns the stored
 * slots that the current guide no longer lists and that it fills with something
 * else. What it simply says nothing about (the past, most often) is kept.
 */
export function findSupersededPrograms<T extends TimeSlot>(
	stored: Iterable<T>,
	current: Iterable<TimeSlot>
): T[] {
	const slotsByChannel = new Map<
		string,
		{ starts: Set<string>; slots: Array<{ start: number; end: number }> }
	>();
	for (const program of current) {
		let channel = slotsByChannel.get(program.externalChannelId);
		if (!channel) {
			channel = { starts: new Set(), slots: [] };
			slotsByChannel.set(program.externalChannelId, channel);
		}
		channel.starts.add(program.startTime);
		channel.slots.push({ start: Date.parse(program.startTime), end: Date.parse(program.endTime) });
	}

	const superseded: T[] = [];
	for (const program of stored) {
		const channel = slotsByChannel.get(program.externalChannelId);
		if (!channel || channel.starts.has(program.startTime)) continue;
		const slot = { start: Date.parse(program.startTime), end: Date.parse(program.endTime) };
		if (channel.slots.some((other) => conflicts(slot, other))) superseded.push(program);
	}
	return superseded;
}
