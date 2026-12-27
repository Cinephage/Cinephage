/**
 * Host hardware/OS family and runtime versions for the telemetry report.
 *
 * Reads only the release files needed to describe the machine type. Hostnames,
 * machine IDs, serial numbers and paths stay out of the returned profile.
 */

import { readFileSync } from 'node:fs';
import { availableParallelism, cpus, platform as nodePlatform, release, totalmem } from 'node:os';
import { getFfmpegCapabilities } from '#lib/server/playback/ffmpeg.js';
import type {
	TelemetryDistro,
	TelemetryRuntime,
	TelemetrySystemBase
} from '#lib/shared/install-count.js';

const DISTRO_IDS: Record<string, TelemetryDistro> = {
	debian: 'debian',
	ubuntu: 'ubuntu',
	unraid: 'unraid',
	alpine: 'alpine',
	truenas: 'truenas',
	synology: 'synology',
	fedora: 'fedora',
	rhel: 'rhel',
	rocky: 'rhel',
	almalinux: 'rhel',
	centos: 'rhel',
	arch: 'arch'
};

const OS_VERSION_PATTERN = /^[0-9][0-9.-]{0,15}$/;
const CPU_MODEL_MAX = 80;
const HARDWARE_NAME_MAX = 80;
const VERSION_PATTERN = /^[0-9A-Za-z._+~-]+$/;

export interface OsRelease {
	distro: TelemetryDistro;
	version: string | null;
	prettyName: string | null;
}

export function parseOsRelease(content: string): OsRelease {
	const fields = new Map<string, string>();
	for (const line of content.split('\n')) {
		const match = /^([A-Z_]+)=(.*)$/.exec(line.trim());
		if (!match) continue;
		fields.set(match[1], match[2].replace(/^"|"$/g, '').trim());
	}
	const id = fields.get('ID')?.toLowerCase() ?? '';
	const pretty = fields.get('PRETTY_NAME')?.toLowerCase() ?? '';
	let distro = DISTRO_IDS[id] ?? 'other';
	if (pretty.includes('truenas')) distro = 'truenas';
	else if (pretty.includes('unraid')) distro = 'unraid';
	else if (pretty.includes('synology') || pretty.includes('dsm')) distro = 'synology';
	const version = fields.get('VERSION_ID') ?? null;
	return {
		distro,
		version: version && OS_VERSION_PATTERN.test(version) ? version : null,
		prettyName: fields.get('PRETTY_NAME') ?? null
	};
}

export function readOsRelease(): OsRelease {
	try {
		return parseOsRelease(readFileSync('/etc/os-release', 'utf8'));
	} catch {
		return { distro: 'other', version: null, prettyName: null };
	}
}

export function parseKernel(release: string): string | null {
	const match = /^(\d{1,3})\.(\d{1,3})/.exec(release);
	return match ? `${match[1]}.${match[2]}` : null;
}

/** Hardware product text: collapse whitespace, reject unknown, cap the length. */
export function cleanHardwareName(
	model: string | undefined,
	maxLength: number = HARDWARE_NAME_MAX
): string | null {
	const cleaned = model?.replace(/\s+/g, ' ').trim();
	if (!cleaned || cleaned.toLowerCase() === 'unknown') return null;
	return cleaned.length > maxLength ? cleaned.slice(0, maxLength - 1).trimEnd() : cleaned;
}

export function cleanCpuModel(model: string | undefined): string | null {
	return cleanHardwareName(model, CPU_MODEL_MAX);
}

/** Some x86 containers make Node report "unknown" for the CPU model. */
export function parseProcCpuModel(content: string): string | null {
	let fallback: string | null = null;
	for (const line of content.split('\n')) {
		const match = /^(model name|Hardware|Processor)\s*:\s*(.+)$/.exec(line.trim());
		if (!match) continue;
		const value = match[2].trim();
		if (match[1] === 'model name') return value;
		if (!fallback) fallback = value;
	}
	return fallback;
}

function readProcCpuModel(): string | null {
	try {
		return cleanCpuModel(parseProcCpuModel(readFileSync('/proc/cpuinfo', 'utf8')) ?? undefined);
	} catch {
		return null;
	}
}

export function memoryGb(bytes: number): number | null {
	if (!Number.isFinite(bytes) || bytes <= 0) return null;
	const gb = Math.round(bytes / 1024 ** 3);
	return gb > 0 ? gb : null;
}

export function coreCount(
	parallelism: number | undefined,
	cpuListLength: number | undefined
): number | null {
	const value = parallelism ?? cpuListLength;
	return value && value > 0 ? Math.trunc(value) : null;
}

/** A runtime version token that is safe to send (no spaces or arbitrary text). */
export function cleanRuntimeVersion(
	value: string | null | undefined,
	maxLength: number
): string | null {
	const cleaned = value?.trim();
	if (!cleaned || !VERSION_PATTERN.test(cleaned)) return null;
	return cleaned.length > maxLength ? cleaned.slice(0, maxLength) : cleaned;
}

export interface SystemInfoSources {
	platform?: NodeJS.Platform;
	release?: string;
	cpus?: Array<{ model?: string }>;
	totalmem?: number;
	parallelism?: number;
	osRelease?: OsRelease;
}

export async function readSystemInfo(
	sources: SystemInfoSources = {}
): Promise<TelemetrySystemBase> {
	const platform = sources.platform ?? nodePlatform();
	const osRelease =
		sources.osRelease ??
		(platform === 'linux'
			? readOsRelease()
			: {
					distro: platform === 'win32' ? 'windows' : platform === 'darwin' ? 'macos' : 'other',
					version: null,
					prettyName: null
				});
	const cpuList = sources.cpus ?? cpus();
	return {
		distro: osRelease.distro,
		os_version: osRelease.version,
		kernel: platform === 'linux' ? parseKernel(sources.release ?? release()) : null,
		cpu_model:
			cleanCpuModel(cpuList[0]?.model) ?? (platform === 'linux' ? readProcCpuModel() : null),
		cores: coreCount(sources.parallelism ?? availableParallelism(), cpuList.length),
		memory_gb: memoryGb(sources.totalmem ?? totalmem())
	};
}

async function getDatabaseSchemaVersion(): Promise<number | null> {
	try {
		const { CURRENT_SCHEMA_VERSION } = await import('#lib/server/db/schema-sync.js');
		return CURRENT_SCHEMA_VERSION;
	} catch {
		return null;
	}
}

export interface RuntimeInfoSources {
	node?: string;
	ffmpegVersion?: string | null;
	schemaVersion?: number | null;
}

export async function readRuntimeInfo(sources: RuntimeInfoSources = {}): Promise<TelemetryRuntime> {
	const ffmpegVersion =
		sources.ffmpegVersion !== undefined
			? sources.ffmpegVersion
			: await getFfmpegCapabilities()
					.then((capabilities) => capabilities.version)
					.catch(() => null);
	const schemaVersion =
		sources.schemaVersion !== undefined ? sources.schemaVersion : await getDatabaseSchemaVersion();
	return {
		node: cleanRuntimeVersion(sources.node ?? process.version, 20),
		ffmpeg: cleanRuntimeVersion(ffmpegVersion ?? undefined, 40),
		database_schema_version: typeof schemaVersion === 'number' ? schemaVersion : null
	};
}
