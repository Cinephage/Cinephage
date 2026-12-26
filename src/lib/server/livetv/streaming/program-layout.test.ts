import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
	clockPacket,
	createProgramSegment,
	createTablePackets,
	readTransportStream,
	type ProgramSegmentFixture,
	type ReadStream,
	type TsStreamFixture
} from '../../../../test/fixtures/mpeg-ts.js';
import { crc32, readProgram, readSection, tableToPackets, tsPackets } from './mpeg-ts';
import { ProgramLayout } from './program-layout';

const loggingMocks = vi.hoisted(() => ({
	debug: vi.fn(),
	info: vi.fn(),
	warn: vi.fn(),
	error: vi.fn()
}));

vi.mock('#lib/logging/index.js', () => ({ createChildLogger: () => loggingMocks }));

const H264 = 0x1b;
const HEVC = 0x24;
const AAC = 0x0f;
const AC3 = 0x81;
const METADATA = 0x15;

const picture = (pid: number, type = H264): TsStreamFixture => ({ type, pid });
const sound = (pid: number, type = AAC): TsStreamFixture => ({ type, pid });

type Layout = Partial<
	Pick<ProgramSegmentFixture, 'pmtPid' | 'pcrPid' | 'program' | 'streams' | 'unlisted'>
>;

/** The layout of the programme, and of an advertisement put into it */
const PROGRAMME: Layout = { pmtPid: 0x20, streams: [picture(0x50), sound(0x101)] };
const ADVERT: Layout = { pmtPid: 0x1000, streams: [picture(0x100), sound(0x102)] };

/** Segments that follow each other in time; each layout counts its packets on its own. */
function segmentMaker() {
	const counters = new Map<Layout, Map<number, number>>();
	let time = 0;
	return (layout: Layout) => {
		const own = counters.get(layout) ?? new Map<number, number>();
		counters.set(layout, own);
		time += 18_000;
		return createProgramSegment({ ...layout, time, counters: own });
	};
}

const newLayout = () => new ProgramLayout('lineup-1');

function send(segments: Uint8Array[]): Uint8Array[] {
	const layout = newLayout();
	return segments.map((segment) => layout.apply(segment));
}

const read = (...segments: Uint8Array[]) => readTransportStream(Buffer.concat(segments));

/** What a segment says about time and content, without the PIDs */
function contentOf({ units }: ReadStream, pids: number[]) {
	return units
		.filter(({ pid }) => pids.includes(pid))
		.map(({ presented, decoded, data }) => ({
			presented,
			decoded,
			data: Buffer.from(data).toString('hex')
		}));
}

function packetsOf(data: Uint8Array): Uint8Array[] {
	return Array.from({ length: data.length / 188 }, (_, at) =>
		data.subarray(at * 188, (at + 1) * 188)
	);
}

const pidOf = (packet: Uint8Array) => ((packet[1] & 0x1f) << 8) | packet[2];

/** The packets without their counters, to compare what was only numbered anew */
const uncounted = (segment: Uint8Array) =>
	packetsOf(segment).map((packet) => {
		const copy = packet.slice();
		copy[3] &= 0xf0;
		return copy;
	});

const countersOf = (segment: Uint8Array, pid: number) =>
	packetsOf(segment)
		.filter((packet) => pidOf(packet) === pid)
		.map((packet) => packet[3] & 0x0f);

const warnings = () => loggingMocks.warn.mock.calls.map(([, message]) => message as string);

beforeEach(() => vi.clearAllMocks());

describe('ProgramLayout', () => {
	it('sends segments that agree as they came', () => {
		const make = segmentMaker();
		const segments = [make(PROGRAMME), make(PROGRAMME), make(PROGRAMME)];

		const output = send(segments);

		output.forEach((segment, at) => expect(segment).toBe(segments[at]));
		expect(loggingMocks.warn).not.toHaveBeenCalled();
	});

	it('sends a segment that lists fewer streams as it came, also after another layout', () => {
		const make = segmentMaker();
		const silent: Layout = { pmtPid: 0x20, streams: [picture(0x50)] };
		const input = [make(PROGRAMME), make(ADVERT), make(silent)];

		const output = send(input);

		expect(output[1]).not.toEqual(input[1]);
		expect(uncounted(output[2])).toEqual(uncounted(input[2]));
	});

	it('gives a segment the PIDs and tables of the first one', () => {
		const make = segmentMaker();
		const input = [make(PROGRAMME), make(ADVERT)];

		const output = send(input);

		expect(output[0]).toBe(input[0]);
		const whole = read(...output);
		expect(whole.tables).toEqual([read(input[0]).tables[0], read(input[0]).tables[0]]);
		expect(new Set(whole.units.map(({ pid }) => pid))).toEqual(new Set([0x50, 0x101]));
		expect(whole.clockPids).toEqual(new Set([0x50]));
		expect(contentOf(read(output[1]), [0x50])).toEqual(contentOf(read(input[1]), [0x100]));
		expect(contentOf(read(output[1]), [0x101])).toEqual(contentOf(read(input[1]), [0x102]));
		// The PAT too is the first one's: it still names the same PMT PID.
		const pats = output.map((segment) => packetsOf(segment).find((p) => pidOf(p) === 0)!);
		expect(pats[1].subarray(4)).toEqual(pats[0].subarray(4));
		expect(loggingMocks.warn).not.toHaveBeenCalled();
	});

	it('pairs the streams by type, not by their place in the table', () => {
		const make = segmentMaker();
		const soundFirst: Layout = { pmtPid: 0x100, streams: [sound(0x101), picture(0x102)] };
		const input = [make(PROGRAMME), make(soundFirst)];

		const output = send(input);

		const whole = read(...output);
		expect(whole.tables[1]).toEqual(whole.tables[0]);
		expect(contentOf(read(output[1]), [0x50])).toEqual(contentOf(read(input[1]), [0x102]));
		expect(contentOf(read(output[1]), [0x101])).toEqual(contentOf(read(input[1]), [0x101]));
	});

	it('drops streams that the first segment has no place for', () => {
		const make = segmentMaker();
		const withExtras: Layout = {
			pmtPid: 0x1000,
			streams: [picture(0x100), { type: METADATA, pid: 0x1f6 }, sound(0x101)],
			unlisted: [0x300]
		};
		const input = [make(PROGRAMME), make(withExtras)];

		const [, advert] = send(input);

		expect(new Set(packetsOf(advert).map(pidOf))).toEqual(new Set([0, 0x20, 0x50, 0x101]));
		expect(read(advert).tables[0].streams.map(({ pid }) => pid)).toEqual([0x50, 0x101]);
	});

	it('passes another video codec on as it came, with one warning that names the channel', () => {
		const make = segmentMaker();
		const hevc: Layout = { pmtPid: 0x1000, streams: [picture(0x100, HEVC), sound(0x101)] };
		const mpeg2: Layout = { pmtPid: 0x1000, streams: [picture(0x100, 0x02), sound(0x101)] };
		const input = [make(PROGRAMME), make(hevc), make(mpeg2), make(PROGRAMME)];

		const output = send(input);

		output.forEach((segment, at) => expect(segment).toBe(input[at]));
		expect(loggingMocks.warn).toHaveBeenCalledTimes(1);
		expect(loggingMocks.warn.mock.calls[0][0]).toEqual({
			lineupItemId: 'lineup-1',
			first: {
				pmtPid: 0x20,
				pcrPid: 0x50,
				streams: [
					{ pid: 0x50, type: H264 },
					{ pid: 0x101, type: AAC }
				]
			},
			segment: {
				pmtPid: 0x1000,
				pcrPid: 0x100,
				streams: [
					{ pid: 0x100, type: HEVC },
					{ pid: 0x101, type: AAC }
				]
			}
		});
	});

	it('takes on a sound that the first segment did not have', () => {
		const make = segmentMaker();
		const silent: Layout = { pmtPid: 0x20, streams: [picture(0x50)] };
		const input = [make(silent), make(PROGRAMME), make(ADVERT)];

		const output = send(input);

		// The sound keeps its PID, so the segment with it needs no change.
		expect(output[1]).toBe(input[1]);
		const [table] = read(output[2]).tables;
		expect(table.version).toBe(read(input[0]).tables[0].version + 1);
		expect(table.streams.map(({ pid, type }) => [pid, type])).toEqual([
			[0x50, H264],
			[0x101, AAC]
		]);
		expect(contentOf(read(output[2]), [0x101])).toEqual(contentOf(read(input[2]), [0x102]));
	});

	it('moves an added stream whose PID is taken', () => {
		const make = segmentMaker();
		const silent: Layout = { pmtPid: 0x20, streams: [picture(0x101)] };
		const input = [make(silent), make(PROGRAMME)];

		const [, output] = send(input);

		expect(read(output).tables[0].streams.map(({ pid }) => pid)).toEqual([0x101, 0x102]);
		expect(contentOf(read(output), [0x101])).toEqual(contentOf(read(input[1]), [0x50]));
		expect(contentOf(read(output), [0x102])).toEqual(contentOf(read(input[1]), [0x101]));
	});

	it('passes on a segment whose clock has a PID of its own, with a warning', () => {
		const make = segmentMaker();
		const ownClock: Layout = { ...ADVERT, pcrPid: 0x1ff };
		const input = [make(PROGRAMME), make(ownClock)];

		const output = send(input);

		expect(output[1]).toBe(input[1]);
		expect(loggingMocks.warn).toHaveBeenCalledTimes(1);
	});

	it('sends the first layout as it came again after a stretch of another one', () => {
		const make = segmentMaker();
		const input = [make(PROGRAMME), make(ADVERT), make(ADVERT), make(PROGRAMME)];

		const output = send(input);

		// Counters go on through the rewritten stretch.
		expect(read(...output.slice(0, 3)).tables).toHaveLength(3);
		expect(read(...output.slice(0, 3)).units.map(({ pid }) => pid)).not.toContain(0x100);
		// The programme is only numbered anew.
		expect(uncounted(output[3])).toEqual(uncounted(input[3]));
		expect(() => read(...output)).not.toThrow();
	});

	it('replaces a table that takes two packets as a whole', () => {
		const make = segmentMaker();
		const descriptors = [5, 200, ...Array<number>(200).fill(7)];
		const long: Layout = {
			pmtPid: 0x1000,
			streams: [picture(0x100), { ...sound(0x102), descriptors }]
		};
		const input = [make(PROGRAMME), make(long)];
		expect(packetsOf(input[1]).filter((p) => pidOf(p) === 0x1000)).toHaveLength(2);

		const output = send(input);

		expect(packetsOf(output[1]).filter((p) => pidOf(p) === 0x20)).toHaveLength(1);
		expect(new Set(packetsOf(output[1]).map(pidOf))).toEqual(new Set([0, 0x20, 0x50, 0x101]));
		expect(read(...output).tables[1]).toEqual(read(input[0]).tables[0]);
	});

	it('keeps a repeated packet a repeat, and counts no packet without payload', () => {
		const make = segmentMaker();
		const first = make(PROGRAMME);
		const packets = packetsOf(make(ADVERT));
		const at = packets.findIndex((packet) => pidOf(packet) === 0x100);
		const clockOnly = clockPacket(0x100, 0, new Map([[0x100, packets[at][3] & 0x0f]]));
		const advert = Buffer.concat([
			...packets.slice(0, at + 1),
			packets[at],
			clockOnly,
			...packets.slice(at + 1)
		]);

		const layout = newLayout();
		layout.apply(first);
		const output = packetsOf(layout.apply(advert));

		const moved = output.filter((packet) => pidOf(packet) === 0x50);
		expect(moved[1]).toEqual(moved[0]);
		expect(moved[2][3] & 0x0f).toBe(moved[0][3] & 0x0f);
		// Without the repeat and the bare clock it reads as one stream.
		const rest = output.filter((packet) => packet !== moved[1] && (packet[3] & 0x10) !== 0);
		expect(() => read(first, Buffer.concat(rest))).not.toThrow();
	});

	it('does not take its layout from a segment without tables', () => {
		const make = segmentMaker();
		// The PAT and the PMT are the first two packets.
		const bare = make(ADVERT).slice(2 * 188);
		const input = [bare, make(PROGRAMME), make(ADVERT)];

		const output = send(input);

		expect(output[0]).toBe(bare);
		expect(output[1]).toBe(input[1]);
		expect(read(output[2]).tables).toEqual(read(input[1]).tables);
		expect(new Set(read(output[2]).units.map(({ pid }) => pid))).toEqual(new Set([0x50, 0x101]));
	});

	const TELETEXT = [0x56, 5, 0x64, 0x65, 0x75, 0x09, 0x00];
	const AC3_DVB = [0x6a, 1, 0];
	const EAC3_DVB = [0x7a, 1, 0];
	const AC3_REGISTERED = [5, 4, 0x41, 0x43, 0x2d, 0x33];
	const PRIVATE = 0x06;
	const data = (pid: number, descriptors: number[]) => ({ type: PRIVATE, pid, descriptors });

	/** The PAT and the PMT are the first two packets of the fixtures. */
	const withoutTables = (segment: Uint8Array) => segment.slice(2 * 188);
	const streamsOf = (segment: Uint8Array) =>
		read(segment).tables[0].streams.map(({ pid, type }) => [pid, type]);
	const pidsOf = (segment: Uint8Array) => new Set(packetsOf(segment).map(pidOf));
	const pidsOfUnits = (...segments: Uint8Array[]) =>
		new Set(read(...segments).units.map(({ pid }) => pid));

	/** A segment whose program map has one flipped bit, which its CRC shows */
	function damaged(segment: Uint8Array): Uint8Array {
		const copy = segment.slice();
		// The low byte of the last PID in the table
		const table = copy.subarray(188, 376);
		const start = 5 + table[4];
		const end = start + 3 + (((table[start + 1] & 0x0f) << 8) | table[start + 2]);
		table[end - 4 - 3] ^= 0x80;
		return copy;
	}

	describe('segments without tables', () => {
		// Its picture is where the programme has its sound.
		const crossed: Layout = { pmtPid: 0x1000, streams: [picture(0x101), sound(0x102)] };

		it('rewrites one as the segment before it', () => {
			const make = segmentMaker();
			const input = [make(PROGRAMME), make(crossed), withoutTables(make(crossed))];

			const output = send(input);

			expect(pidsOfUnits(...output)).toEqual(new Set([0x50, 0x101]));
			const [, , bare] = output;
			expect(pidsOf(bare)).toEqual(new Set([0x50, 0x101]));
			expect(contentOf(read(output[0], output[1], bare), [0x50]).slice(10)).toEqual(
				contentOf(read(input[2]), [0x101])
			);
		});

		it('sends one as it came after a segment that went out so', () => {
			const make = segmentMaker();
			const input = [
				withoutTables(make(PROGRAMME)),
				make(PROGRAMME),
				withoutTables(make(PROGRAMME)),
				make(crossed),
				make(PROGRAMME),
				withoutTables(make(PROGRAMME))
			];

			const output = send(input);

			for (const at of [0, 1, 2]) expect(output[at]).toBe(input[at]);
			for (const at of [4, 5]) expect(uncounted(output[at])).toEqual(uncounted(input[at]));
		});

		it('sends one as it came after a move to another source', () => {
			const make = segmentMaker();
			const layout = newLayout();
			layout.apply(make(PROGRAMME));
			layout.apply(make(crossed));
			const elsewhere = new Map([0x101, 0x102].map((pid) => [pid, 12]));
			const bare = withoutTables(createProgramSegment({ ...crossed, counters: elsewhere }));

			layout.sourceChanged();

			expect(uncounted(layout.apply(bare))).toEqual(uncounted(bare));
			// The layout of the response is still the first one.
			expect(pidsOf(layout.apply(make(crossed)))).toEqual(new Set([0, 0x20, 0x50, 0x101]));
		});

		it('counts a damaged table as none, and takes the next one', () => {
			const make = segmentMaker();
			const first = damaged(make(PROGRAMME));
			const input = [first, make(PROGRAMME), damaged(make(PROGRAMME)), make(ADVERT)];

			const output = send(input);

			for (const at of [0, 1, 2]) expect(output[at]).toBe(input[at]);
			expect(read(output[3]).tables).toEqual(read(input[1]).tables);

			// A later table with a right CRC serves the whole segment.
			const twice = Buffer.concat([damaged(make(ADVERT)), make(ADVERT)]);
			const [, mapped] = send([make(PROGRAMME), twice]);
			expect(pidsOf(mapped)).toEqual(new Set([0, 0x20, 0x50, 0x101]));
		});

		it('drops a damaged table from a segment that it rewrites', () => {
			const make = segmentMaker();
			const input = [make(PROGRAMME), make(ADVERT), damaged(make(ADVERT))];

			const output = send(input);

			expect(pidsOf(output[2])).toEqual(new Set([0, 0x50, 0x101]));
			expect(loggingMocks.warn).not.toHaveBeenCalled();
		});
	});

	describe('limits on tables', () => {
		/** Descriptors of no meaning, 202 bytes each */
		const filler = (count: number) =>
			Array.from({ length: count }, () => [5, 200, ...Array<number>(200).fill(7)]).flat();
		const big: Layout = {
			pmtPid: 0x20,
			streams: [picture(0x50), { ...sound(0x101), descriptors: filler(4) }]
		};

		it('sends a segment as it came when long tables would blow it up', () => {
			const make = segmentMaker();
			const first = make(big);
			const advert = make(ADVERT);
			const tables = advert.subarray(0, 2 * 188);
			const many = (count: number) =>
				new Uint8Array(Buffer.concat([...Array<Uint8Array>(count).fill(tables), advert]));
			const [full, next, within] = [many(400), withoutTables(make(ADVERT)), many(200)];
			const layout = newLayout();
			layout.apply(first);

			const startedAt = Date.now();
			expect(layout.apply(full)).toBe(full);
			expect(Date.now() - startedAt).toBeLessThan(10_000);
			// What follows without tables belongs to it.
			expect(layout.apply(next)).toBe(next);
			expect(loggingMocks.warn).toHaveBeenCalledTimes(1);

			const rewritten = layout.apply(within);
			expect(rewritten).not.toBe(within);
			expect(rewritten.length - within.length).toBeLessThanOrEqual(256 * 1024);
		});

		it('holds to that also without a program in the segment', () => {
			const make = segmentMaker();
			const layout = newLayout();
			layout.apply(make(big));
			layout.apply(make(ADVERT));
			// Program maps alone, on the PID where the advertisement had them
			const maps = make(ADVERT).subarray(188, 2 * 188);
			const full = new Uint8Array(Buffer.concat(Array<Uint8Array>(400).fill(maps)));

			expect(uncounted(layout.apply(full))).toEqual(uncounted(full));
			expect(loggingMocks.warn).toHaveBeenCalledTimes(1);
		});

		it('counts as if it had not tried', () => {
			const make = segmentMaker();
			const first = make(big);
			const advert = make(ADVERT);
			const tables = advert.subarray(0, 2 * 188);
			const full = Buffer.concat([advert, ...Array<Uint8Array>(400).fill(tables)]);
			const last = make(ADVERT);
			const layout = newLayout();
			layout.apply(first);
			layout.apply(full);

			const output = layout.apply(last);

			const counters = (segment: Uint8Array, pid: number) =>
				packetsOf(segment)
					.filter((packet) => pidOf(packet) === pid)
					.map((packet) => packet[3] & 0x0f);
			expect(counters(output, 0x50)[0]).toBe((counters(first, 0x50).at(-1)! + 1) % 16);
		});

		it('takes no layout from a table longer than the standard allows', () => {
			const make = segmentMaker();
			const long: Layout = {
				pmtPid: 0x30,
				streams: [picture(0x60), { ...sound(0x61), descriptors: filler(6) }]
			};
			const input = [make(long), make(PROGRAMME), make(ADVERT)];

			const output = send(input);

			expect(output[0]).toBe(input[0]);
			expect(output[1]).toBe(input[1]);
			expect(read(output[2]).tables).toEqual(read(input[1]).tables);
		});

		it('does not extend a table beyond that length', () => {
			const make = segmentMaker();
			const nearlyFull: Layout = {
				pmtPid: 0x20,
				streams: [{ ...picture(0x50), descriptors: filler(4) }]
			};
			const long: Layout = {
				pmtPid: 0x1000,
				streams: [picture(0x100), { ...sound(0x102), descriptors: filler(1) }]
			};
			const input = [make(nearlyFull), make(long)];

			const [, output] = send(input);

			expect(pidsOf(output)).toEqual(new Set([0, 0x20, 0x50]));
			expect(read(output).tables).toEqual(read(input[0]).tables);
			expect(loggingMocks.warn).toHaveBeenCalledTimes(1);
		});
	});

	describe('pairing', () => {
		/** What a layout makes of a segment with another one, after the first segment */
		function mapped(first: Layout, second: Layout) {
			const make = segmentMaker();
			const input = [make(first), make(second)];
			const output = send(input);
			return { input, output, segment: output[1] };
		}
		const withSound = (...streams: TsStreamFixture[]): Layout => ({
			pmtPid: 0x1000,
			streams: [picture(0x100), ...streams]
		});

		it('takes on the sound of another codec when none has a partner', () => {
			const make = segmentMaker();
			const other = withSound(sound(0x102, AC3));
			const input = [make(PROGRAMME), make(other), make(other), make(PROGRAMME)];

			const output = send(input);

			expect(streamsOf(output[1])).toEqual([
				[0x50, H264],
				[0x101, AAC],
				[0x102, AC3]
			]);
			expect(contentOf(read(output[1]), [0x102])).toEqual(contentOf(read(input[1]), [0x102]));
			// Added once, and the programme keeps the program map that the response now has.
			for (const at of [2, 3]) expect(streamsOf(output[at])).toEqual(streamsOf(output[1]));
			expect(contentOf(read(output[3]), [0x101])).toEqual(contentOf(read(input[3]), [0x101]));
			expect(loggingMocks.warn).not.toHaveBeenCalled();
		});

		it.each([
			['of the programme after a start in an advertisement', AC3, []],
			['announced in private data', PRIVATE, AC3_DVB]
		])('keeps the sound %s', (_what, type, descriptors) => {
			const make = segmentMaker();
			const programme: Layout = {
				pmtPid: 0x20,
				streams: [picture(0x50), { type, pid: 0x101, descriptors }]
			};
			const input = [make(ADVERT), make(programme), make(programme), make(programme)];

			const output = send(input);

			for (const at of [1, 2, 3]) {
				const sent = read(output[at]);
				expect(sent.tables[0].streams).toHaveLength(3);
				const [, , added] = sent.tables[0].streams;
				expect(contentOf(sent, [added.pid])).toEqual(contentOf(read(input[at]), [0x101]));
			}
		});

		it('adds only the first of several sounds without a partner', () => {
			const { segment } = mapped(PROGRAMME, withSound(sound(0x102, AC3), sound(0x103, 0x03)));

			expect(streamsOf(segment).map(([pid]) => pid)).toEqual([0x50, 0x101, 0x102]);
			expect(warnings()).toEqual([expect.stringContaining('left out')]);
		});

		it('leaves out a second sound that the first segment did not have', () => {
			const first: Layout = {
				pmtPid: 0x20,
				streams: [picture(0x50), sound(0x101), sound(0x103, AC3)]
			};
			const { segment } = mapped(first, withSound(sound(0x102), sound(0x103)));

			expect(pidsOfUnits(segment)).toEqual(new Set([0x50, 0x101]));
			expect(warnings()).toHaveLength(1);
		});

		it('keeps one program map when the advertisements have a sound more', () => {
			const make = segmentMaker();
			const extra = withSound(sound(0x102), sound(0x103, AC3));
			const input = [make(PROGRAMME), make(extra), make(PROGRAMME), make(extra)];

			const output = send(input);

			const tables = output.flatMap((segment) => read(segment).tables);
			expect(tables).toEqual(Array(4).fill(tables[0]));
		});

		it('adds a picture when the first segment had none', () => {
			const radio: Layout = { pmtPid: 0x20, streams: [sound(0x101)] };
			const { segment } = mapped(radio, { ...ADVERT, pcrPid: 0x102 });

			expect(streamsOf(segment)).toEqual([
				[0x101, AAC],
				[0x100, H264]
			]);
			expect(read(segment).clockPids).toEqual(new Set([0x101]));
		});

		it('keeps teletext that both have, and drops what only one has', () => {
			const first: Layout = {
				pmtPid: 0x20,
				streams: [picture(0x50), sound(0x101), data(0x105, TELETEXT)]
			};
			const same = withSound(sound(0x102), data(0x200, TELETEXT));
			const { input, segment } = mapped(first, same);

			expect(pidsOf(segment)).toEqual(new Set([0, 0x20, 0x50, 0x101, 0x105]));
			expect(contentOf(read(segment), [0x105])).toEqual(contentOf(read(input[1]), [0x200]));

			const french = [0x56, 5, 0x66, 0x72, 0x61, 0x09, 0x00];
			const different = mapped(first, withSound(sound(0x102), data(0x105, french)));
			expect(pidsOf(different.segment)).toEqual(new Set([0, 0x20, 0x50, 0x101]));
			const unknown = mapped(PROGRAMME, same);
			expect(pidsOf(unknown.segment)).toEqual(new Set([0, 0x20, 0x50, 0x101]));
			expect(loggingMocks.warn).not.toHaveBeenCalled();
		});

		it.each([
			['E-AC-3 for AC-3 in private data', AC3_DVB, EAC3_DVB, [0x50, 0x102]],
			['AC-3 by registration for AC-3 by descriptor', AC3_DVB, AC3_REGISTERED, [0x50, 0x101]]
		])('takes %s for what it is', (_what, first, second, pids) => {
			const { segment } = mapped(
				{ pmtPid: 0x20, streams: [picture(0x50), data(0x101, first)] },
				withSound(data(0x102, second))
			);

			expect(pidsOfUnits(segment)).toEqual(new Set(pids));
			expect(loggingMocks.warn).not.toHaveBeenCalled();
		});

		it('does not take another codec on the same PID for the same stream', () => {
			const layout = (descriptors: number[]): Layout => ({
				pmtPid: 0x20,
				streams: [picture(0x50), data(0x101, descriptors)]
			});
			const { segment } = mapped(layout(AC3_DVB), layout(EAC3_DVB));

			expect(pidsOfUnits(segment)).toEqual(new Set([0x50, 0x102]));
		});

		const own = (type: number) => ({ type, pid: 0x101, descriptors: [] });
		it.each([
			['AC-3 of its own type for AC-3 in private data', data(0x101, AC3_DVB), own(0x81)],
			['AC-3 in private data for AC-3 of its own type', own(0x81), data(0x101, AC3_DVB)],
			['E-AC-3 of its own type for E-AC-3 in private data', data(0x101, EAC3_DVB), own(0x87)],
			['E-AC-3 in private data for E-AC-3 of its own type', own(0x87), data(0x101, EAC3_DVB)]
		])('pairs %s', (_what, first, second) => {
			const { input, segment } = mapped(
				{ pmtPid: 0x20, streams: [picture(0x50), first] },
				withSound({ ...second, pid: 0x102 })
			);

			// The program map keeps the type and descriptors of the first segment.
			expect(read(segment).tables).toEqual(read(input[0]).tables);
			expect(pidsOfUnits(segment)).toEqual(new Set([0x50, 0x101]));
		});

		it.each([
			['AC-3 of its own type and E-AC-3 in private data', own(0x81), data(0x101, EAC3_DVB)],
			['AC-3 in private data and E-AC-3 of its own type', data(0x101, AC3_DVB), own(0x87)]
		])('does not pair %s', (_what, first, second) => {
			const { segment } = mapped(
				{ pmtPid: 0x20, streams: [picture(0x50), first] },
				withSound({ ...second, pid: 0x102 })
			);

			expect(streamsOf(segment).map(([pid]) => pid)).toEqual([0x50, 0x101, 0x102]);
		});

		it('does not take another type of the same codec for the same stream', () => {
			const layout = (type: number): Layout => ({
				pmtPid: 0x20,
				streams: [picture(0x50), sound(0x101, type)]
			});
			const { input, segment } = mapped(layout(0x03), layout(0x04));

			expect(read(segment).tables).toEqual(read(input[0]).tables);
		});

		it('pairs MPEG audio of either version', () => {
			const layout = (pid: number, type: number): Layout => ({
				pmtPid: pid,
				streams: [picture(pid + 1), sound(pid + 2, type)]
			});
			const { input, segment } = mapped(layout(0x20, 0x03), layout(0x40, 0x04));

			expect(read(segment).tables).toEqual(read(input[0]).tables);
			expect(pidsOfUnits(segment)).toEqual(new Set([0x21, 0x22]));
		});

		it('pairs MPEG pictures of either version', () => {
			const layout = (pid: number, type: number): Layout => ({
				pmtPid: pid,
				streams: [picture(pid + 1, type)]
			});
			const { input, segment } = mapped(layout(0x20, 0x01), layout(0x40, 0x02));

			expect(read(segment).tables).toEqual(read(input[0]).tables);
			expect(pidsOfUnits(segment)).toEqual(new Set([0x21]));
		});

		it('rewrites a segment of another program number', () => {
			const { segment } = mapped(PROGRAMME, { ...PROGRAMME, program: 7 });

			expect(readProgram(segment)?.number).toBe(1);
		});

		it('rewrites a segment that only has its program map elsewhere', () => {
			const { segment } = mapped(PROGRAMME, { ...PROGRAMME, pmtPid: 0x30 });

			expect(pidsOf(segment)).toEqual(new Set([0, 0x20, 0x50, 0x101]));
		});

		it.each([
			['the clock moves to the sound', { ...PROGRAMME, pcrPid: 0x101 }],
			[
				'another codec takes the PID of the picture',
				{ pmtPid: 0x20, streams: [picture(0x50, HEVC), sound(0x101)] }
			]
		])('does not take it for the same layout when %s', (_what, second) => {
			const { input, segment } = mapped(PROGRAMME, second);

			expect(segment).toBe(input[1]);
			expect(warnings()).toEqual([expect.stringContaining('sent as it is')]);
		});

		it.each([
			['both have a PID of its own', 0x51, 0x1ff, [0x51]],
			['neither has a clock', 0x1fff, 0x1fff, []]
		])('maps the clock when %s', (_what, first, second, clocks) => {
			const { segment } = mapped({ ...PROGRAMME, pcrPid: first }, { ...ADVERT, pcrPid: second });

			expect(pidsOfUnits(segment)).toEqual(new Set([0x50, 0x101]));
			expect(read(segment).clockPids).toEqual(new Set(clocks));
			expect(loggingMocks.warn).not.toHaveBeenCalled();
		});

		it.each([
			['the first', 0x1fff, 0x1ff],
			['the other', 0x51, 0x1fff]
		])('cannot map a clock that only one has, not %s', (_what, first, second) => {
			const { input, segment } = mapped(
				{ ...PROGRAMME, pcrPid: first },
				{ ...ADVERT, pcrPid: second }
			);

			expect(segment).toBe(input[1]);
		});

		it.each([
			['the PID of its program map', 0x20, 0x1000],
			['PID 0', 0, 0]
		])('cannot map a clock that is carried on %s', (_what, first, second) => {
			const { input, segment } = mapped(
				{ ...PROGRAMME, pcrPid: first },
				{ ...ADVERT, pcrPid: second }
			);

			expect(segment).toBe(input[1]);
			expect(warnings()).toEqual([expect.stringContaining('sent as it is')]);
		});

		it('keeps added streams off the PIDs of the program map and the clock', () => {
			const silent: Layout = { pmtPid: 0x101, pcrPid: 0x102, streams: [picture(0x50)] };
			const { segment } = mapped(silent, { ...withSound(sound(0x101)), pcrPid: 0x1ff });

			expect(streamsOf(segment)).toEqual([
				[0x50, H264],
				[0x103, AAC]
			]);
		});

		it('gives each added stream a PID of its own, and none that has no content', () => {
			const silent: Layout = { pmtPid: 0x20, streams: [picture(0x50)] };
			const two = mapped(silent, withSound(sound(0x50), sound(0x101)));
			expect(streamsOf(two.segment).map(([pid]) => pid)).toEqual([0x50, 0x101, 0x102]);

			const onNull = mapped(silent, { ...withSound(sound(0x1fff)), pcrPid: 0x100 });
			expect(streamsOf(onNull.segment).map(([pid]) => pid)).toEqual([0x50]);
		});

		it('sends a segment as it came when its own layout changes within it', () => {
			const make = segmentMaker();
			const first = make(PROGRAMME);
			const changes = Buffer.concat([
				make(ADVERT),
				make({ pmtPid: 0x1000, streams: [picture(0x100), sound(0x103)] })
			]);
			const gainsSound = Buffer.concat([
				make({ pmtPid: 0x20, streams: [picture(0x50)] }),
				make(PROGRAMME)
			]);

			for (const second of [changes, gainsSound]) {
				vi.clearAllMocks();
				const [, output] = send([first, second]);
				expect(output).toBe(second);
				expect(warnings()).toEqual([expect.stringContaining('sent as it is')]);
			}
		});

		it('does not mind the program map of another program on the same PID', () => {
			const make = segmentMaker();
			const first = make(PROGRAMME);
			const both = Buffer.concat([
				make(ADVERT),
				make({ pmtPid: 0x1000, program: 2, streams: [picture(0x300)] }).subarray(188, 376)
			]);

			const [, output] = send([first, both]);

			expect(pidsOf(output)).toEqual(new Set([0, 0x20, 0x50, 0x101]));
		});
	});

	describe('the packets of a rewritten segment', () => {
		const rewritten = (advert: Uint8Array) => {
			const layout = newLayout();
			layout.apply(segmentMaker()(PROGRAMME));
			return layout.apply(advert);
		};

		it('keeps null packets and the PIDs of the standard', () => {
			const nothing = new Uint8Array(188).fill(0xff);
			nothing.set([0x47, 0x1f, 0xff, 0x10]);
			const service = createTablePackets(0x11, 0x42, [1, 2, 3]);

			const output = rewritten(Buffer.concat([segmentMaker()(ADVERT), service, nothing]));

			const [kept, padding] = packetsOf(output).slice(-2);
			expect(kept).toEqual(new Uint8Array(service));
			expect(padding).toEqual(nothing);
		});

		it.each([
			['the PID of the program map', 0x1000],
			['PID 0', 0]
		])('drops another kind of table on %s', (_what, pid) => {
			const make = segmentMaker();
			const advert = make(ADVERT);
			const other = createTablePackets(pid, 0x80, [1, 2, 3]);

			const output = rewritten(Buffer.concat([advert, other]));

			expect(output).toHaveLength(advert.length);
		});

		it('drops what is between the packets, and goes on after it', () => {
			const advert = segmentMaker()(ADVERT);
			const broken = Buffer.concat([
				advert.subarray(0, 4 * 188),
				new Uint8Array(100).fill(1),
				advert.subarray(4 * 188),
				advert.subarray(0, 50)
			]);

			const output = rewritten(broken);

			expect(output).toEqual(rewritten(advert));
			expect(output.length % 188).toBe(0);
		});

		it('drops the cut rest of a stream only right after a change', () => {
			const make = segmentMaker();
			const [first, one, two] = [make(PROGRAMME), make(ADVERT), make(ADVERT)];
			const rest = packetsOf(one)
				.find((packet) => pidOf(packet) === 0x100)!
				.slice();
			rest[1] &= ~0x40;
			const clock = clockPacket(0x100, 0, new Map());
			const cut = (segment: Uint8Array) =>
				new Uint8Array(
					Buffer.concat([segment.subarray(0, 376), clock, rest, segment.subarray(376)])
				);
			const layout = newLayout();
			layout.apply(first);

			const [changed, same] = [layout.apply(cut(one)), layout.apply(cut(two))];

			const video = (segment: Uint8Array) =>
				packetsOf(segment).filter((packet) => pidOf(packet) === 0x50);
			const plain = video(rewritten(one)).length;
			// The bare clock stays either way.
			expect(video(changed)).toHaveLength(plain + 1);
			expect(video(same)).toHaveLength(plain + 2);
		});
	});

	describe('continuity counters', () => {
		const PIDS = [0, 0x20, 0x50, 0x101];

		/** A layout that has rewritten an advertisement, and the maker it used */
		function afterAdvert(frames = 5) {
			const make = segmentMaker();
			const layout = newLayout();
			const head = [
				layout.apply(make(PROGRAMME)),
				layout.apply(createProgramSegment({ ...ADVERT, time: 18_000, frames }))
			];
			return { make, layout, head };
		}

		it('only notes them as long as nothing is rewritten', () => {
			const layout = newLayout();
			const first = segmentMaker()(PROGRAMME);

			expect(layout.apply(first)).toBe(first);
			// The same counters again, as a source may send them
			expect(layout.apply(first)).toBe(first);
		});

		it('numbers every segment anew after a rewritten one', () => {
			// Whatever the counters of the advertisement ended on
			for (let frames = 1; frames <= 16; frames++) {
				const { make, layout, head } = afterAdvert(frames);
				const input = [make(PROGRAMME), make(PROGRAMME), make(PROGRAMME)];
				const copies = input.map((segment) => segment.slice());

				const output = input.map((segment) => layout.apply(segment));

				expect(() => read(...head, ...output)).not.toThrow();
				expect(output.map(uncounted)).toEqual(copies.map(uncounted));
				expect(input).toEqual(copies);
			}
		});

		/** A segment of the programme with a packet twice, then one without payload */
		function doubled(segment: Uint8Array): Uint8Array {
			const packets = packetsOf(segment);
			const at = packets.findIndex((packet) => pidOf(packet) === 0x50);
			const bare = clockPacket(0x50, 0, new Map([[0x50, packets[at][3] & 0x0f]]));
			return new Uint8Array(
				Buffer.concat([...packets.slice(0, at + 1), packets[at], bare, ...packets.slice(at + 1)])
			);
		}

		it('keeps what was sent twice and what has no payload as they were', () => {
			const { make, layout, head } = afterAdvert();
			const input = doubled(make(PROGRAMME));

			const output = layout.apply(input);

			expect(uncounted(output)).toEqual(uncounted(input));
			const [one, twice, bare, next] = countersOf(output, 0x50);
			expect([twice, bare]).toEqual([one, one]);
			expect(next).toBe((one + 1) % 16);
			const [before] = countersOf(head[1], 0x50).slice(-1);
			expect(one).toBe((before + 1) % 16);
		});

		it('counts on from the last one past a first packet without payload', () => {
			const { make, layout, head } = afterAdvert();
			const packets = packetsOf(make(PROGRAMME));
			const at = packets.findIndex((packet) => pidOf(packet) === 0x50);
			const before = (packets[at][3] + 15) % 16;
			const bare = clockPacket(0x50, 0, new Map([[0x50, before]]));
			const input = new Uint8Array(
				Buffer.concat([...packets.slice(0, at), bare, ...packets.slice(at)])
			);

			const output = layout.apply(input);

			const [last] = countersOf(head[1], 0x50).slice(-1);
			expect(countersOf(output, 0x50).slice(0, 2)).toEqual([last, (last + 1) % 16]);
		});

		it('keeps a lost packet missed', () => {
			const { make, layout } = afterAdvert();
			const packets = packetsOf(make(PROGRAMME));
			const lost = packets.filter((packet) => pidOf(packet) === 0x50)[3];
			const input = new Uint8Array(Buffer.concat(packets.filter((packet) => packet !== lost)));

			const output = layout.apply(input);

			const steps = (segment: Uint8Array) =>
				countersOf(segment, 0x50).map((counter, at, all) =>
					at ? (counter - all[at - 1] + 16) % 16 : 0
				);
			expect(steps(output)).toEqual(steps(input));
			expect(steps(output)).toContain(2);
		});

		it('leaves the counter of a packet without content alone', () => {
			const { make, layout } = afterAdvert();
			const nothing = new Uint8Array(188).fill(0xff);
			nothing.set([0x47, 0x1f, 0xff, 0x17]);

			for (let at = 0; at < 2; at++) {
				const output = layout.apply(
					new Uint8Array(Buffer.concat([make(PROGRAMME), nothing, nothing]))
				);
				expect(packetsOf(output).slice(-2)).toEqual([nothing, nothing]);
			}
		});

		it('numbers on through segments that cannot be mapped', () => {
			const { make, layout, head } = afterAdvert();
			const hevc: Layout = { ...PROGRAMME, streams: [picture(0x50, HEVC), sound(0x101)] };

			const output = [make(hevc), make(PROGRAMME)].map((segment) => layout.apply(segment));

			for (const pid of PIDS) {
				const counters = [...head, ...output].flatMap((segment) => countersOf(segment, pid));
				counters.forEach((counter, at) => {
					if (at) expect(counter).toBe((counters[at - 1] + 1) % 16);
				});
			}
		});
	});

	describe('a layout that was extended', () => {
		const silent: Layout = { pmtPid: 0x20, streams: [picture(0x50)] };
		const lists = (segment: Uint8Array) => read(segment).tables[0].streams.map(({ pid }) => pid);

		it('is sent whole with every segment after the one that brought the stream', () => {
			const make = segmentMaker();
			const input = [make(silent), make(PROGRAMME), make(silent), make(PROGRAMME), make(silent)];

			const output = send(input);

			expect(output[1]).toBe(input[1]);
			expect(output.map(lists)).toEqual([[0x50], ...Array(4).fill([0x50, 0x101])]);
			expect(read(output[2]).tables[0]).toEqual(
				read(output[1]).tables[0] && {
					...read(output[1]).tables[0],
					version: read(output[2]).tables[0].version
				}
			);
			// Only the tables differ.
			const rest = (segment: Uint8Array) =>
				uncounted(segment).filter((packet) => ![0, 0x20].includes(pidOf(packet)));
			expect(rest(output[2])).toEqual(rest(input[2]));
			expect(loggingMocks.warn).not.toHaveBeenCalled();
		});

		it('keeps a clock on a PID of its own', () => {
			const make = segmentMaker();
			const clocked = (layout: Layout): Layout => ({ ...layout, pcrPid: 0x1ff });
			const input = [make(clocked(silent)), make(clocked(PROGRAMME)), make(clocked(silent))];

			const output = send(input);

			expect(lists(output[2])).toEqual([0x50, 0x101]);
			expect(read(output[2]).clockPids).toEqual(new Set([0x1ff]));
		});

		it('drops what it has no place for when it gives a segment its tables', () => {
			const make = segmentMaker();
			const withData: Layout = {
				pmtPid: 0x20,
				// One on the PID of the sound, one on a PID of its own
				streams: [picture(0x50), { type: METADATA, pid: 0x101 }, { type: METADATA, pid: 0x1f6 }]
			};

			const [, , output] = send([make(silent), make(PROGRAMME), make(withData)]);

			expect(pidsOf(output)).toEqual(new Set([0, 0x20, 0x50]));
		});

		it('keeps one program map with a silent programme and advertisements with sound', () => {
			const make = segmentMaker();
			const input = [make(silent), make(ADVERT), make(silent), make(ADVERT)];

			const output = send(input);

			const tables = output.slice(1).flatMap((segment) => read(segment).tables);
			expect(tables).toEqual(Array(3).fill(tables[0]));
		});

		it('sends a response that began before its sound as it came', () => {
			const make = segmentMaker();
			const input = [make(silent), make(PROGRAMME), make(PROGRAMME), make(PROGRAMME)];

			const output = send(input);

			output.forEach((segment, at) => expect(segment).toBe(input[at]));
		});

		it('sends the segment that extends it as it came, though it lists less', () => {
			const make = segmentMaker();
			const own: Layout = { pmtPid: 0x20, streams: [picture(0x50), sound(0x101, AC3)] };
			const other: Layout = { pmtPid: 0x20, streams: [picture(0x50), sound(0x103)] };
			const input = [make(own), make(other), make(own)];

			const output = send(input);

			expect(output[1]).toBe(input[1]);
			expect(lists(output[2])).toEqual([0x50, 0x101, 0x103]);
		});

		it('is only the one that was sent', () => {
			const make = segmentMaker();
			const filler = [5, 200, ...Array<number>(200).fill(7)];
			const long: Layout = {
				pmtPid: 0x20,
				streams: [{ ...picture(0x50), descriptors: [...filler, ...filler, ...filler, ...filler] }]
			};
			const first = make(long);
			const advert = make(ADVERT);
			const tables = advert.subarray(0, 376);
			const full = new Uint8Array(Buffer.concat([advert, ...Array<Uint8Array>(400).fill(tables)]));
			const later = make({ pmtPid: 0x40, streams: [picture(0x41)] });

			const output = send([first, full, later]);

			expect(output[1]).toBe(full);
			expect(lists(output[2])).toEqual([0x50]);
		});
	});

	describe('pictures and sounds without a place', () => {
		it('leaves out a second picture, with a warning', () => {
			const extra: Layout = {
				...ADVERT,
				streams: [picture(0x100), picture(0x110, HEVC), sound(0x102)]
			};

			const [, output] = send([segmentMaker()(PROGRAMME), segmentMaker()(extra)]);

			expect(pidsOf(output)).toEqual(new Set([0, 0x20, 0x50, 0x101]));
			expect(warnings()).toEqual([expect.stringContaining('left out')]);
		});

		it('cannot map another video codec, also with a clock of its own', () => {
			const make = segmentMaker();
			const input = [
				make({ ...PROGRAMME, pcrPid: 0x51 }),
				make({ ...ADVERT, pcrPid: 0x1ff, streams: [picture(0x100, HEVC), sound(0x102)] })
			];

			const output = send(input);

			expect(output[1]).toBe(input[1]);
		});

		it('warns once of each kind of trouble', () => {
			const make = segmentMaker();
			const extra: Layout = { ...ADVERT, streams: [...ADVERT.streams!, sound(0x103, AC3)] };
			const hevc: Layout = { ...ADVERT, streams: [picture(0x100, HEVC)] };

			send([make(PROGRAMME), make(extra), make(hevc), make(extra), make(hevc)]);

			expect(warnings()).toEqual([
				expect.stringContaining('left out'),
				expect.stringContaining('sent as it is')
			]);
		});

		it('names the codec of private data in a warning', () => {
			const make = segmentMaker();
			const hevc: Layout = { ...ADVERT, streams: [picture(0x100, HEVC), data(0x102, AC3_DVB)] };

			send([make(PROGRAMME), make(hevc)]);

			expect(loggingMocks.warn.mock.calls[0][0]).toMatchObject({
				segment: { streams: [{ pid: 0x100 }, { pid: 0x102, type: PRIVATE, codec: 'AC-3' }] }
			});
		});

		it('does not pair a stream that is announced for packets without content', () => {
			const make = segmentMaker();
			const first: Layout = {
				pmtPid: 0x20,
				pcrPid: 0x101,
				streams: [sound(0x101), picture(0x1fff)]
			};

			const [, output] = send([make(first), make({ ...ADVERT, pcrPid: 0x102 })]);

			expect(pidsOfUnits(output)).toEqual(new Set([0x100, 0x101]));
		});
	});

	describe('a segment whose layout changes within it', () => {
		const asItCame = (second: Uint8Array) => {
			const [, output] = send([segmentMaker()(PROGRAMME), second]);
			return output === second;
		};
		const joined = (...layouts: Layout[]) => {
			const make = segmentMaker();
			return new Uint8Array(Buffer.concat(layouts.map((layout) => make(layout))));
		};
		const withMetadata = (layout: Layout, pid = 0x1f6): Layout => ({
			...layout,
			streams: [...layout.streams!, { type: METADATA, pid }]
		});

		it('is also one whose program map moves', () => {
			expect(asItCame(joined(ADVERT, { ...ADVERT, pmtPid: 0x300 }))).toBe(true);
			expect(warnings()).toEqual([expect.stringContaining('sent as it is')]);
		});

		it.each([
			['on the PID where it was', 0x1000],
			['on another PID', 0x300]
		])('is also one that goes on as another program, with its map %s', (_what, pmtPid) => {
			const other = { pmtPid, program: 2, streams: [picture(0x301), sound(0x302)] };

			expect(asItCame(joined(ADVERT, other))).toBe(true);
			expect(warnings()).toEqual([expect.stringContaining('sent as it is')]);
		});

		/** Program associations that name other programs, or tables of another kind */
		const tables = (tableId: number, count: number) =>
			Array.from({ length: count }, (_, at) =>
				createTablePackets(0, tableId, [(at + 2) >> 8, (at + 2) & 0xff, 0xe3, 0])
			);

		it.each([
			['associations of other programs', 0],
			['tables of another kind', 0x80]
		])('gets through thousands of different %s', (_what, tableId) => {
			const many = new Uint8Array(
				Buffer.concat([segmentMaker()(PROGRAMME), ...tables(tableId, 4000)])
			);
			const startedAt = Date.now();

			expect(asItCame(many)).toBe(true);
			expect(Date.now() - startedAt).toBeLessThan(5_000);
			expect(warnings()).toEqual([expect.stringContaining('sent as it is')]);
		});

		it.each([
			[7, false],
			[8, true]
		])('counts %i other tables beside the association: %s', (count, givesUp) => {
			const second = Buffer.concat([segmentMaker()(ADVERT), ...tables(0x80, count)]);

			expect(asItCame(new Uint8Array(second))).toBe(givesUp);
		});

		/** An association of another program that says it is one section of two */
		function partOfAssociation(): Uint8Array {
			const packets = createTablePackets(0, 0, [0, 2, 0xe3, 0]);
			// A copy of its own: the `slice` of a Buffer is none.
			const section = new Uint8Array(readSection(packets, tsPackets(packets).next().value!)!);
			section[7] = 1;
			const sum = crc32(section.subarray(0, -4));
			new DataView(section.buffer).setUint32(section.length - 4, sum);
			return tableToPackets(section);
		}

		it.each([
			['one section of an association that has two', partOfAssociation()],
			['a network table ahead of the association', createTablePackets(0, 0, [0, 0, 0xe0, 0x10])]
		])('does not mind %s', (what, table) => {
			const parts = [segmentMaker()(ADVERT), table];
			if (what.startsWith('a network')) parts.reverse();

			expect(asItCame(new Uint8Array(Buffer.concat(parts)))).toBe(false);
		});

		it('counts damaged tables like any other', () => {
			const damagedTables = tables(0x80, 8).map((packets) => {
				const copy = packets.slice();
				copy[12] ^= 1;
				return copy;
			});
			const second = Buffer.concat([segmentMaker()(ADVERT), ...damagedTables]);

			expect(asItCame(new Uint8Array(second))).toBe(true);
		});

		it('sends a segment with the same tables over and over as it came', () => {
			const programme = segmentMaker()(PROGRAMME);
			const again = Array<Uint8Array>(2_000).fill(programme.subarray(0, 376));
			const full = new Uint8Array(Buffer.concat([programme, ...again]));

			expect(asItCame(full)).toBe(true);
			expect(loggingMocks.warn).not.toHaveBeenCalled();
		});

		it('does not mind where the map of another program is', () => {
			// Program 1 stays on PID 0x1000, program 2 is named along with it.
			const pat = createTablePackets(0, 0, [0, 1, 0xf0, 0x00, 0, 2, 0xe3, 0x00]);

			expect(asItCame(new Uint8Array(Buffer.concat([joined(ADVERT), pat])))).toBe(false);
		});

		it('is not one that only gains metadata', () => {
			expect(asItCame(joined(ADVERT, withMetadata(ADVERT)))).toBe(false);
			const agreeing = joined(PROGRAMME, withMetadata(PROGRAMME));
			expect(asItCame(agreeing)).toBe(true);
			expect(loggingMocks.warn).not.toHaveBeenCalled();
		});

		it.each([
			[8, false],
			[9, true]
		])('gives up on %i different program maps: %s', (count, givesUp) => {
			const maps = Array.from({ length: count }, (_, at) => withMetadata(ADVERT, 0x1f0 + at));

			expect(asItCame(joined(...maps))).toBe(givesUp);
			expect(warnings()).toHaveLength(givesUp ? 1 : 0);
		});

		it('counts program maps that take turns once each', () => {
			const two = Array.from({ length: 12 }, (_, at) => withMetadata(ADVERT, 0x1f0 + (at % 2)));

			expect(asItCame(joined(...two))).toBe(false);
		});

		it('gets through a segment full of program maps', () => {
			const advert = segmentMaker()(ADVERT);
			const map = advert.subarray(188, 376);
			const full = new Uint8Array(Buffer.concat([advert, ...Array<Uint8Array>(20_000).fill(map)]));
			const startedAt = Date.now();

			expect(asItCame(full)).toBe(false);
			expect(Date.now() - startedAt).toBeLessThan(10_000);
		});
	});

	describe('a segment without tables after others', () => {
		const bare = (segment: Uint8Array) => segment.slice(2 * 188);
		const crossed: Layout = { pmtPid: 0x1000, streams: [picture(0x101), sound(0x102)] };

		it('goes out as it came after a segment that did, though its PIDs would fit', () => {
			const make = segmentMaker();
			const layout = newLayout();
			layout.apply(make(PROGRAMME));
			layout.apply(make(crossed));
			layout.apply(make(PROGRAMME));
			const advert = bare(make(crossed));

			expect(uncounted(layout.apply(advert))).toEqual(uncounted(advert));
		});

		it('is not rewritten when it has a PID that the last one had no use for', () => {
			const make = segmentMaker();
			const layout = newLayout();
			layout.apply(make(PROGRAMME));
			layout.apply(make(crossed));
			// The programme: its sound is where the advertisement has its picture.
			const programme = bare(make(PROGRAMME));
			const advert = bare(make(crossed));

			expect(uncounted(layout.apply(programme))).toEqual(uncounted(programme));
			expect(pidsOf(layout.apply(advert))).toEqual(new Set([0x50, 0x101]));
		});
	});

	describe('the start of a stream in a rewritten segment', () => {
		/** The segment with the end of a picture ahead, whose start is not there */
		function cut(segment: Uint8Array, pid: number): Uint8Array {
			const rest = packetsOf(segment)
				.find((packet) => pidOf(packet) === pid)!
				.slice();
			rest[1] &= ~0x40;
			return new Uint8Array(Buffer.concat([segment.subarray(0, 376), rest, segment.subarray(376)]));
		}
		const pictures = (segment: Uint8Array) => countersOf(segment, 0x50).length;

		it('stays when only another stream joins', () => {
			const make = segmentMaker();
			const teletext = (pid: number) => data(pid, TELETEXT);
			const layout = newLayout();
			layout.apply(make({ ...PROGRAMME, streams: [...PROGRAMME.streams!, teletext(0x60)] }));
			layout.apply(make(ADVERT));
			const input = cut(make({ ...ADVERT, streams: [...ADVERT.streams!, teletext(0x103)] }), 0x100);

			const output = layout.apply(input);

			expect(pictures(output)).toBe(countersOf(input, 0x100).length);
		});

		it('stays after a segment that went out as it came', () => {
			const make = segmentMaker();
			const layout = newLayout();
			layout.apply(make(PROGRAMME));
			const input = cut(make({ ...PROGRAMME, program: 7 }), 0x50);

			const output = layout.apply(input);

			expect(pictures(output)).toBe(pictures(input));
		});
	});

	describe('the tables of the first segment', () => {
		it('are not taken when the association is longer than the standard allows', () => {
			const make = segmentMaker();
			const others = Array.from({ length: 260 }, () => [0, 0, 0xe0, 0x10]).flat();
			const pat = createTablePackets(0, 0, [0, 1, 0xe0, 0x20, ...others]);
			const long = new Uint8Array(Buffer.concat([pat, make(PROGRAMME).subarray(188)]));

			const [, , output] = send([long, make(PROGRAMME), make(ADVERT)]);

			expect(packetsOf(output).filter((packet) => pidOf(packet) === 0)).toHaveLength(1);
		});

		it('are those of one program map, also with one ahead of the association', () => {
			const make = segmentMaker();
			const stray = make({ pmtPid: 0x20, streams: [picture(0x50), sound(0x101), sound(0x102)] });
			const first = new Uint8Array(Buffer.concat([stray.subarray(188, 376), make(PROGRAMME)]));

			const [, output] = send([first, make(ADVERT)]);

			expect(streamsOf(output).map(([pid]) => pid)).toEqual([0x50, 0x101]);
		});

		it('cannot be given the clock of a segment when their own is on a table', () => {
			const make = segmentMaker();
			const input = [make({ ...PROGRAMME, pcrPid: 0x20 }), make({ ...ADVERT, pcrPid: 0x1ff })];

			const output = send(input);

			expect(output[1]).toBe(input[1]);
		});
	});

	it('takes its layout from the table that names a program, not from a network table', () => {
		const make = segmentMaker();
		const network = createTablePackets(0, 0, [0, 0, 0xe0, 0x10]);
		const first = Buffer.concat([network, make(PROGRAMME)]);

		const [, output] = send([first, make(ADVERT)]);

		const [pat] = packetsOf(output);
		// Program 1 has its map on PID 0x20.
		expect([...pat.subarray(13, 17)]).toEqual([0, 1, 0xe0, 0x20]);
	});
});
