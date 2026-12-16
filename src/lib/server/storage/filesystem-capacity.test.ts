import { describe, it, expect } from 'vitest';
import { filesystemKey, summarizeFilesystemCapacity } from './filesystem-capacity.js';

const TB = 1024 ** 4;

describe('filesystemKey', () => {
	it('prefers the device id', () => {
		expect(
			filesystemKey({ id: 'a', path: '/a', totalSpaceBytes: 10, freeSpaceBytes: 5 }, 'dev:42')
		).toBe('dev:42');
	});

	it('falls back to the size/free pair', () => {
		expect(
			filesystemKey({ id: 'a', path: '/a', totalSpaceBytes: 10, freeSpaceBytes: 5 }, null)
		).toBe('space:10:5');
	});

	it('returns null when the folder has no capacity data', () => {
		expect(filesystemKey({ id: 'a', path: '/a', totalSpaceBytes: null }, 'dev:42')).toBeNull();
		expect(filesystemKey({ id: 'a', path: '/a', totalSpaceBytes: 0 }, 'dev:42')).toBeNull();
	});
});

describe('summarizeFilesystemCapacity', () => {
	it('counts folders on the same filesystem once', () => {
		const capacity = summarizeFilesystemCapacity([
			{
				id: 'movies',
				path: '/mnt/user/movies',
				totalSpaceBytes: 49 * TB,
				freeSpaceBytes: 30 * TB,
				filesystemId: 'dev:1'
			},
			{
				id: 'tv',
				path: '/mnt/user/tv',
				totalSpaceBytes: 49 * TB,
				freeSpaceBytes: 30 * TB,
				filesystemId: 'dev:1'
			}
		]);
		expect(capacity.totalBytes).toBe(49 * TB);
		expect(capacity.freeBytes).toBe(30 * TB);
		expect(capacity.usedBytes).toBe(19 * TB);
		expect(capacity.filesystemCount).toBe(1);
	});

	it('adds up distinct filesystems', () => {
		const capacity = summarizeFilesystemCapacity([
			{
				id: 'a',
				path: '/a',
				totalSpaceBytes: 4 * TB,
				freeSpaceBytes: 1 * TB,
				filesystemId: 'dev:1'
			},
			{
				id: 'b',
				path: '/b',
				totalSpaceBytes: 8 * TB,
				freeSpaceBytes: 2 * TB,
				filesystemId: 'dev:2'
			}
		]);
		expect(capacity.totalBytes).toBe(12 * TB);
		expect(capacity.freeBytes).toBe(3 * TB);
		expect(capacity.usedBytes).toBe(9 * TB);
		expect(capacity.filesystemCount).toBe(2);
	});

	it('skips folders without capacity data', () => {
		const capacity = summarizeFilesystemCapacity([
			{
				id: 'a',
				path: '/a',
				totalSpaceBytes: 4 * TB,
				freeSpaceBytes: 1 * TB,
				filesystemId: 'dev:1'
			},
			{ id: 'ro', path: '/ro', totalSpaceBytes: null, freeSpaceBytes: null, filesystemId: null }
		]);
		expect(capacity.totalBytes).toBe(4 * TB);
		expect(capacity.filesystemCount).toBe(1);
	});
});
