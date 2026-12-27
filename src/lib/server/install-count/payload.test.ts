import { describe, expect, it } from 'vitest';
import { archFamily, countedVersion, installAge, installKind, platformFamily } from './payload.js';

describe('telemetry message helpers', () => {
	it.each([
		['v0.19.0', '0.19.0'],
		['0.19.0', '0.19.0'],
		['dev-20261225-2692', 'dev'],
		['sha-1a2b3c4', 'dev'],
		['0.19.0-custom', 'dev'],
		['dev-local', 'dev']
	])('counts version %s as %s', (version, counted) => {
		expect(countedVersion(version)).toBe(counted);
	});

	it('recognises how it was installed', () => {
		expect(installKind({ CINEPHAGE_INSTALL: 'docker' }, {})).toBe('docker');
		expect(installKind({ CINEPHAGE_INSTALL: 'docker', HOST_OS: 'Unraid' }, {})).toBe('unraid');
		expect(installKind({ CINEPHAGE_INSTALL: 'proxmox' }, {})).toBe('proxmox');
		expect(installKind({ CINEPHAGE_INSTALL: 'podman' }, {})).toBe('podman');
		expect(installKind({ CINEPHAGE_INSTALL: 'kubernetes' }, {})).toBe('kubernetes');
		expect(installKind({ CINEPHAGE_INSTALL: 'my-server' }, {})).toBe('other');
		expect(installKind({ KUBERNETES_SERVICE_HOST: '10.0.0.1' }, {})).toBe('kubernetes');
		expect(installKind({}, { docker: true })).toBe('docker');
		expect(installKind({}, { podman: true, docker: true })).toBe('podman');
		expect(installKind({}, {})).toBe('native');
	});

	it('lets the runtime win over the docker value baked into the image', () => {
		expect(
			installKind(
				{ HOST_OS: 'Unraid', CINEPHAGE_INSTALL: 'docker', KUBERNETES_SERVICE_HOST: '10.0.0.1' },
				{ podman: true, docker: true }
			)
		).toBe('unraid');
		expect(
			installKind(
				{ CINEPHAGE_INSTALL: 'docker', KUBERNETES_SERVICE_HOST: '10.0.0.1' },
				{ podman: true, docker: true }
			)
		).toBe('kubernetes');
		expect(installKind({ CINEPHAGE_INSTALL: 'docker' }, { podman: true, docker: true })).toBe(
			'podman'
		);
	});

	it.each([
		[0, '0-1w'],
		[7, '1-4w'],
		[28, '1-6m'],
		[180, '6m+'],
		[-3, '0-1w']
	])('puts an install of %i days in %s', (days, age) => {
		const now = new Date('2027-01-13T12:00:00Z');
		expect(installAge(new Date(now.getTime() - days * 24 * 60 * 60 * 1000), now)).toBe(age);
	});

	it('maps platforms and architectures to a small allowlist', () => {
		expect(platformFamily('linux')).toBe('linux');
		expect(platformFamily('win32')).toBe('windows');
		expect(platformFamily('darwin')).toBe('macos');
		expect(platformFamily('aix')).toBe('other');
		expect(archFamily('x64')).toBe('x64');
		expect(archFamily('arm64')).toBe('arm64');
		expect(archFamily('ia32')).toBe('other');
	});
});
