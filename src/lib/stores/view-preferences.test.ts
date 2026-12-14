import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('$app/env', () => ({ browser: true }));

class MemoryStorage {
	private data = new Map<string, string>();
	getItem(key: string): string | null {
		return this.data.get(key) ?? null;
	}
	setItem(key: string, value: string): void {
		this.data.set(key, String(value));
	}
	removeItem(key: string): void {
		this.data.delete(key);
	}
}

const throwingStorage = {
	getItem() {
		throw new Error('blocked');
	},
	setItem() {
		throw new Error('blocked');
	},
	removeItem() {
		throw new Error('blocked');
	}
};

let local: MemoryStorage;
let session: MemoryStorage;

// The store reads storage when its module is first evaluated, so each test
// sets up storage and then imports a fresh copy.
async function loadStore() {
	vi.resetModules();
	const mod = await import('./view-preferences.svelte.js');
	return mod.viewPreferences;
}

describe('viewPreferences storage', () => {
	beforeEach(() => {
		local = new MemoryStorage();
		session = new MemoryStorage();
		vi.stubGlobal('localStorage', local);
		vi.stubGlobal('sessionStorage', session);
	});

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it('defaults to grid without grouping', async () => {
		const prefs = await loadStore();
		expect(prefs.viewMode).toBe('grid');
		expect(prefs.groupByCollection).toBe(false);
	});

	it('restores both choices from localStorage', async () => {
		local.setItem('library-view-mode', 'list');
		local.setItem('library-group-by-collection', 'true');
		const prefs = await loadStore();
		expect(prefs.viewMode).toBe('list');
		expect(prefs.groupByCollection).toBe(true);
	});

	it('falls back to a value an older build left in sessionStorage', async () => {
		session.setItem('library-view-mode', 'list');
		session.setItem('library-group-by-collection', 'true');
		const prefs = await loadStore();
		expect(prefs.viewMode).toBe('list');
		expect(prefs.groupByCollection).toBe(true);
	});

	it('prefers localStorage over sessionStorage', async () => {
		local.setItem('library-view-mode', 'grid');
		session.setItem('library-view-mode', 'list');
		const prefs = await loadStore();
		expect(prefs.viewMode).toBe('grid');
	});

	it('ignores an unknown stored view mode', async () => {
		local.setItem('library-view-mode', 'mosaic');
		const prefs = await loadStore();
		expect(prefs.viewMode).toBe('grid');
	});

	it('writes changes to localStorage so they survive a closed tab', async () => {
		const prefs = await loadStore();
		prefs.toggleViewMode();
		prefs.toggleGroupByCollection();
		expect(local.getItem('library-view-mode')).toBe('list');
		expect(local.getItem('library-group-by-collection')).toBe('true');
		expect(session.getItem('library-view-mode')).toBeNull();
	});

	it('falls back to defaults and keeps working when storage is blocked', async () => {
		vi.stubGlobal('localStorage', throwingStorage);
		vi.stubGlobal('sessionStorage', throwingStorage);
		const prefs = await loadStore();
		expect(prefs.viewMode).toBe('grid');
		expect(() => prefs.setViewMode('list')).not.toThrow();
		expect(prefs.viewMode).toBe('list');
	});
});
