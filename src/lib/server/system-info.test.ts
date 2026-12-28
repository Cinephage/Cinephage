import { describe, expect, it } from 'vitest';
import {
	cleanCpuModel,
	cleanRuntimeVersion,
	coreCount,
	memoryGb,
	parseKernel,
	parseOsRelease,
	parseProcCpuModel,
	readRuntimeInfo,
	readSystemInfo
} from './system-info.js';

const DEBIAN_OS_RELEASE = `PRETTY_NAME="Debian GNU/Linux 13 (trixie)"
NAME="Debian GNU/Linux"
VERSION_ID="13"
ID=debian
HOME_URL="https://www.debian.org/"`;

describe('system information', () => {
	it('reads distro and version from os-release, keeping only a simple version', () => {
		expect(parseOsRelease(DEBIAN_OS_RELEASE)).toEqual({
			distro: 'debian',
			version: '13',
			prettyName: 'Debian GNU/Linux 13 (trixie)'
		});
		expect(
			parseOsRelease(`ID=debian\nPRETTY_NAME="TrueNAS SCALE 24.10"\nVERSION_ID="24.10"`).distro
		).toBe('truenas');
		expect(parseOsRelease(`ID=unknown\nVERSION_ID="rolling"`).version).toBeNull();
	});

	it('keeps only the kernel major.minor', () => {
		expect(parseKernel('6.18.50+rpt-rpi-2712')).toBe('6.18');
		expect(parseKernel('5.15.0-91-generic')).toBe('5.15');
		expect(parseKernel('not-a-kernel')).toBeNull();
	});

	it('takes the first CPU model, collapsed and capped at 80 characters', () => {
		expect(cleanCpuModel('  AMD   Ryzen 9\n7950X  ')).toBe('AMD Ryzen 9 7950X');
		expect(cleanCpuModel(undefined)).toBeNull();
		expect(cleanCpuModel('unknown')).toBeNull();
		const long = cleanCpuModel('x'.repeat(200));
		expect(long).not.toBeNull();
		expect(long!.length).toBeLessThanOrEqual(80);
	});

	it('falls back to /proc/cpuinfo when Node reports an unknown model', () => {
		expect(
			parseProcCpuModel('processor\t: 0\nmodel name\t: AMD Ryzen 5 7600 6-Core Processor\n')
		).toBe('AMD Ryzen 5 7600 6-Core Processor');
		expect(parseProcCpuModel('processor\t: 0\nHardware\t: BCM2712\n')).toBe('BCM2712');
		expect(parseProcCpuModel('processor\t: 0\n')).toBeNull();
	});

	it('rounds memory to whole GB and ignores unusable numbers', () => {
		expect(memoryGb(8 * 1024 ** 3)).toBe(8);
		expect(memoryGb(7.6 * 1024 ** 3)).toBe(8);
		expect(memoryGb(0)).toBeNull();
		expect(memoryGb(Number.NaN)).toBeNull();
	});

	it('uses the available parallelism when there is one', () => {
		expect(coreCount(4, 8)).toBe(4);
		expect(coreCount(undefined, 8)).toBe(8);
		expect(coreCount(0, 0)).toBeNull();
	});

	it('builds a Linux system profile', async () => {
		const info = await readSystemInfo({
			platform: 'linux',
			release: '6.18.50+rpt-rpi-2712',
			osRelease: parseOsRelease(DEBIAN_OS_RELEASE),
			cpus: [{ model: 'AMD Ryzen 9 7950X 16-Core Processor' }],
			totalmem: 32 * 1024 ** 3,
			parallelism: 16
		});

		expect(info).toEqual({
			distro: 'debian',
			os_version: '13',
			kernel: '6.18',
			cpu_model: 'AMD Ryzen 9 7950X 16-Core Processor',
			cores: 16,
			memory_gb: 32
		});
	});

	it('maps other platforms without a Linux kernel', async () => {
		const info = await readSystemInfo({
			platform: 'win32',
			cpus: [{ model: 'Intel(R) Core(TM) i5-12400' }],
			totalmem: 16 * 1024 ** 3,
			parallelism: 6
		});

		expect(info).toEqual({
			distro: 'windows',
			os_version: null,
			kernel: null,
			cpu_model: 'Intel(R) Core(TM) i5-12400',
			cores: 6,
			memory_gb: 16
		});
	});

	it('keeps runtime version strings to safe tokens', () => {
		expect(cleanRuntimeVersion(' v22.11.0 ', 20)).toBe('v22.11.0');
		expect(cleanRuntimeVersion('7.1.2-0+deb13u1', 40)).toBe('7.1.2-0+deb13u1');
		expect(cleanRuntimeVersion('ffmpeg version 7.1', 40)).toBeNull();
		expect(cleanRuntimeVersion('', 20)).toBeNull();
		expect(cleanRuntimeVersion('x'.repeat(30), 10)).toBe('xxxxxxxxxx');
	});

	it('reports node, ffmpeg and database schema versions', async () => {
		const info = await readRuntimeInfo({
			node: 'v26.15.0',
			ffmpegVersion: '7.1.7-0+deb13u1',
			schemaVersion: 238
		});
		expect(info).toEqual({
			node: 'v26.15.0',
			ffmpeg: '7.1.7-0+deb13u1',
			database_schema_version: 238
		});
		expect(
			await readRuntimeInfo({ node: 'v26', ffmpegVersion: null, schemaVersion: null })
		).toEqual({
			node: 'v26',
			ffmpeg: null,
			database_schema_version: null
		});
	});
});
