import { describe, expect, it } from 'vitest';
import { groupFoldersByDisk } from './disk-usage.js';
import type { RootFolderBreakdownItem } from './utils.js';

function folder(
	id: string,
	usedBytes: number,
	disk: { id: string; total: number; free: number } | null
): RootFolderBreakdownItem {
	return {
		id,
		name: id,
		mediaType: 'movie',
		mediaSubType: 'standard',
		itemCount: 1,
		usedBytes,
		totalSpaceBytes: disk?.total ?? null,
		freeSpaceBytes: disk?.free ?? null,
		filesystemId: disk?.id ?? null
	};
}

const DISK_A = { id: 'dev:1', total: 1000, free: 500 };
const DISK_B = { id: 'dev:2', total: 400, free: 300 };

const percents = (disk: { segments: Array<{ percent: number }> }) =>
	disk.segments.reduce((sum, segment) => sum + segment.percent, 0);

describe('groupFoldersByDisk', () => {
	it('counts a shared disk once and never takes one folder for the outside of another', () => {
		const disks = groupFoldersByDisk([folder('movies', 200, DISK_A), folder('tv', 180, DISK_A)]);

		expect(disks).toHaveLength(1);
		expect(disks[0]).toMatchObject({
			totalBytes: 1000,
			freeBytes: 500,
			usedPercent: 50,
			outsideBytes: 120
		});
		expect(disks[0].segments.map((s) => [s.label, s.bytes])).toEqual([
			['movies', 200],
			['tv', 180],
			['Outside library', 120],
			['Free', 500]
		]);
		expect(percents(disks[0])).toBeCloseTo(100);
	});

	it('gives each disk its own bar, and its folders their own colors', () => {
		const disks = groupFoldersByDisk([
			folder('movies', 200, DISK_A),
			folder('tv', 60, DISK_B),
			folder('anime', 100, DISK_A)
		]);

		expect(disks.map((d) => [d.key, d.outsideBytes])).toEqual([
			['dev:1', 200],
			['dev:2', 40]
		]);
		const slots = disks.flatMap((d) => d.folders.map((f) => f.slot));
		expect(new Set(slots).size).toBe(3);
	});

	it('draws the smallest folders of a crowded disk as one segment but still lists them', () => {
		const sizes = [10, 90, 80, 5, 70, 60];
		const [disk] = groupFoldersByDisk(sizes.map((size, i) => folder(`f${i}`, size, DISK_A)));

		expect(disk.folders).toHaveLength(6);
		expect(disk.folders.filter((f) => f.slot === null).map((f) => f.id)).toEqual(['f0', 'f3']);
		expect(disk.segments.find((s) => s.kind === 'smaller')).toMatchObject({
			label: '2 smaller folders',
			bytes: 15
		});
		expect(percents(disk)).toBeCloseTo(100);
	});

	it('keeps the free space right when symlinked media weighs more than the disk', () => {
		const [disk] = groupFoldersByDisk([folder('movies', 5000, DISK_A)]);

		expect(disk.outsideBytes).toBe(0);
		expect(disk.segments.map((s) => [s.kind, s.bytes, s.percent])).toEqual([
			['folder', 5000, 50],
			['free', 500, 50]
		]);
	});

	it('does not put folders without disk data on one disk', () => {
		const disks = groupFoldersByDisk([folder('a', 10, null), folder('b', 20, null)]);

		expect(disks).toHaveLength(2);
		expect(disks[0]).toMatchObject({ totalBytes: null, segments: [] });
	});

	it('leaves an empty folder out of the bar but in the list', () => {
		const [disk] = groupFoldersByDisk([folder('empty', 0, DISK_A), folder('tv', 100, DISK_A)]);

		expect(disk.segments.map((s) => s.label)).toEqual(['tv', 'Outside library', 'Free']);
		expect(disk.folders.map((f) => f.id)).toEqual(['empty', 'tv']);
	});
});
