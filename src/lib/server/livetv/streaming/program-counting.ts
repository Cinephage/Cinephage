/** Continuity counters for a stream that is put together from several. */

import { continuityCounter, hasPayload, numberPackets, TS_PACKET_BYTES } from './mpeg-ts.js';

/**
 * Continues the counters of what was sent over the packets of one segment. The
 * steps that the source made from packet to packet are kept: a packet sent twice
 * stays one, a packet without payload keeps the count, and a lost packet stays
 * missed.
 */
export class Counting {
	/** The counter of the packet before, on each PID as the segment came */
	private readonly source = new Map<number, number>();

	/** @param counters - The last counter sent on each PID; updated */
	constructor(readonly counters: Map<number, number>) {}

	/** Give a packet, which came on `pid`, its PID and counter. */
	number(packet: Uint8Array, pid: number, target: number): void {
		const counter = continuityCounter(packet, 0);
		const last = this.counters.get(target);
		const before = this.source.get(pid);
		let given = counter;
		if (last !== undefined) {
			// The first packet of a segment follows on what was sent.
			const step = before === undefined ? Number(hasPayload(packet, 0)) : counter - before;
			given = (last + step) & 0x0f;
		}
		this.source.set(pid, counter);
		this.counters.set(target, given);
		numberPackets(packet, target, given);
	}

	/** Number the packets of a table that replaces one. */
	table(packets: Uint8Array, pid: number): void {
		const last = this.counters.get(pid);
		const first = last === undefined ? 0 : (last + 1) & 0x0f;
		numberPackets(packets, pid, first);
		this.counters.set(pid, (first + packets.length / TS_PACKET_BYTES - 1) & 0x0f);
	}
}
