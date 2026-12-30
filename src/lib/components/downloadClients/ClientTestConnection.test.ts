import { mount, unmount } from 'svelte';
import { afterEach, describe, expect, it } from 'vitest';
import type { ConnectionTestResult } from '#lib/types/downloadClient.js';
import ClientTestConnection from './ClientTestConnection.svelte';

let mounted: ReturnType<typeof mount> | null = null;

afterEach(async () => {
	if (mounted) await unmount(mounted);
	mounted = null;
	document.body.innerHTML = '';
});

function warning(testResult: ConnectionTestResult) {
	mounted = mount(ClientTestConnection, {
		target: document.body,
		props: {
			testing: false,
			testResult,
			saving: false,
			error: null,
			isFormValid: true,
			mode: 'add',
			onTest: () => {},
			onSave: () => {},
			onClose: () => {}
		}
	});
	return document.querySelector('.alert-warning')?.textContent ?? null;
}

describe('ClientTestConnection', () => {
	it('warns about a folder Cinephage cannot find, next to the passed test', () => {
		const text = warning({
			success: true,
			details: {
				unreachableFolders: [
					{ media: 'movie', path: '/dl', ignoredCategory: { name: 'films', path: '/data/films' } }
				]
			}
		});
		expect(document.querySelector('.alert-success')).not.toBeNull();
		expect(text).toContain('Movies will be saved in /dl');
		expect(text).toContain('/data/films');
		expect(text).not.toContain('TV shows');
	});

	it('shows no warning when every folder is found', () => {
		expect(warning({ success: true, details: { version: '5.1.0' } })).toBeNull();
	});
});
