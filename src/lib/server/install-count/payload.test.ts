import { describe, expect, it } from 'vitest';
import {
	archFamily,
	bucketActivity,
	bucketAdmins,
	bucketCatalog,
	bucketLibraries,
	bucketMediaServers,
	bucketSmall,
	bucketUsers,
	countedVersion,
	installAge,
	installKind,
	platformFamily
} from './payload.js';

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
		expect(installKind({ CINEPHAGE_INSTALL: 'docker' })).toBe('docker');
		expect(installKind({ CINEPHAGE_INSTALL: 'docker', HOST_OS: 'Unraid' })).toBe('unraid');
		expect(installKind({ CINEPHAGE_INSTALL: 'proxmox' })).toBe('proxmox');
		expect(installKind({ CINEPHAGE_INSTALL: 'my-server' })).toBe('other');
		expect(installKind({})).toBe('other');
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

	it('buckets counts so exact numbers never leave the install', () => {
		expect(bucketUsers(0)).toBe('0');
		expect(bucketUsers(1)).toBe('1');
		expect(bucketUsers(5)).toBe('2-5');
		expect(bucketUsers(6)).toBe('6-20');
		expect(bucketUsers(21)).toBe('21+');
		expect(bucketAdmins(0)).toBe('0');
		expect(bucketAdmins(6)).toBe('6+');
		expect(bucketSmall(2)).toBe('2-5');
		expect(bucketSmall(6)).toBe('6+');
		expect(bucketLibraries(0)).toBe('0');
		expect(bucketLibraries(3)).toBe('1-3');
		expect(bucketLibraries(4)).toBe('4-10');
		expect(bucketLibraries(11)).toBe('11+');
		expect(bucketCatalog(0)).toBe('0');
		expect(bucketCatalog(100)).toBe('1-100');
		expect(bucketCatalog(101)).toBe('101-1000');
		expect(bucketCatalog(1000)).toBe('101-1000');
		expect(bucketCatalog(1001)).toBe('1001-10000');
		expect(bucketCatalog(10001)).toBe('10001+');
		expect(bucketActivity(0)).toBe('0');
		expect(bucketActivity(5)).toBe('1-5');
		expect(bucketActivity(20)).toBe('6-20');
		expect(bucketActivity(21)).toBe('21-100');
		expect(bucketActivity(101)).toBe('101+');
		expect(bucketMediaServers(0)).toBe('0');
		expect(bucketMediaServers(1)).toBe('1');
		expect(bucketMediaServers(2)).toBe('2+');
	});
});
