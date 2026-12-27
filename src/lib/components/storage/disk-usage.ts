import type { RootFolderBreakdownItem } from './utils.js';

/** Folders that get a segment of their own; more hues than this are hard to tell apart. */
export const MAX_FOLDER_SEGMENTS = 4;

export type DiskFolder = {
	id: string;
	name: string;
	usedBytes: number;
	/** Color slot, or null when the folder is part of the "smaller folders" segment. */
	slot: number | null;
};

export type DiskSegment = {
	key: string;
	kind: 'folder' | 'smaller' | 'outside' | 'free';
	label: string;
	/** Real size, for labels. */
	bytes: number;
	/** Share of the disk, 0 to 100. The segments of one disk add up to 100. */
	percent: number;
	slot: number | null;
};

export type Disk = {
	key: string;
	/** Null when the size of the disk could not be read. */
	totalBytes: number | null;
	freeBytes: number;
	usedPercent: number;
	/** Space taken by files that are not in the library. */
	outsideBytes: number;
	folders: DiskFolder[];
	segments: DiskSegment[];
};

/**
 * Groups the root folders by the filesystem they live on. statfs() describes
 * the whole filesystem for each folder on it, so what is free and what lies
 * outside the library can only be told per disk, never per folder.
 */
export function groupFoldersByDisk(items: RootFolderBreakdownItem[]): Disk[] {
	const groups = new Map<string, RootFolderBreakdownItem[]>();
	for (const item of items) {
		const measured = Number(item.totalSpaceBytes ?? 0) > 0;
		// Without a size nothing says two folders share a disk.
		const key = measured && item.filesystemId ? item.filesystemId : `folder:${item.id}`;
		const group = groups.get(key);
		if (group) group.push(item);
		else groups.set(key, [item]);
	}

	// Slots run on from one disk to the next, so two disks do not both start
	// with the same color for two different folders.
	let nextSlot = 0;
	return [...groups].map(([key, group]) => {
		const hasSmaller = group.length > MAX_FOLDER_SEGMENTS;
		const shown = new Set(
			(hasSmaller
				? [...group].sort((a, b) => b.usedBytes - a.usedBytes).slice(0, MAX_FOLDER_SEGMENTS)
				: group
			).map((item) => item.id)
		);
		const folders = group.map((item): DiskFolder => ({
			id: item.id,
			name: item.name,
			usedBytes: item.usedBytes,
			slot: shown.has(item.id) ? nextSlot++ % MAX_FOLDER_SEGMENTS : null
		}));
		return buildDisk(key, group[0], folders);
	});
}

function buildDisk(key: string, source: RootFolderBreakdownItem, folders: DiskFolder[]): Disk {
	const totalBytes = Number(source.totalSpaceBytes ?? 0);
	if (!(totalBytes > 0)) {
		return {
			key,
			totalBytes: null,
			freeBytes: 0,
			usedPercent: 0,
			outsideBytes: 0,
			folders,
			segments: []
		};
	}

	const freeBytes = Math.min(Math.max(0, Number(source.freeSpaceBytes ?? 0)), totalBytes);
	const usedBytes = totalBytes - freeBytes;
	const trackedBytes = folders.reduce((sum, folder) => sum + folder.usedBytes, 0);
	const outsideBytes = Math.max(0, usedBytes - trackedBytes);
	// Symlinked media can weigh more than the disk that holds the links: the
	// folders then share the used part, and the free space keeps its real share.
	const scale = trackedBytes > usedBytes ? usedBytes / trackedBytes : 1;

	const folderSegment = (
		segment: Pick<DiskSegment, 'key' | 'kind' | 'label' | 'bytes' | 'slot'>
	): DiskSegment => ({ ...segment, percent: ((segment.bytes * scale) / totalBytes) * 100 });

	const segments: DiskSegment[] = folders
		.filter((folder) => folder.slot !== null)
		.map((folder) =>
			folderSegment({
				key: folder.id,
				kind: 'folder',
				label: folder.name,
				bytes: folder.usedBytes,
				slot: folder.slot
			})
		);
	const smaller = folders.filter((folder) => folder.slot === null);
	segments.push(
		folderSegment({
			key: 'smaller',
			kind: 'smaller',
			label: `${smaller.length} smaller folder${smaller.length === 1 ? '' : 's'}`,
			bytes: smaller.reduce((sum, folder) => sum + folder.usedBytes, 0),
			slot: null
		}),
		{
			key: 'outside',
			kind: 'outside',
			label: 'Outside library',
			bytes: outsideBytes,
			percent: (outsideBytes / totalBytes) * 100,
			slot: null
		},
		{
			key: 'free',
			kind: 'free',
			label: 'Free',
			bytes: freeBytes,
			percent: (freeBytes / totalBytes) * 100,
			slot: null
		}
	);

	return {
		key,
		totalBytes,
		freeBytes,
		usedPercent: Math.round((usedBytes / totalBytes) * 100),
		outsideBytes,
		folders,
		segments: segments.filter((segment) => segment.bytes > 0)
	};
}
