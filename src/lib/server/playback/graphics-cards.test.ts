import { afterEach, describe, expect, it, vi } from 'vitest';
import { playbackSettingsSchema } from '#lib/validation/schemas.js';

const probes = vi.hoisted(() => ({
	probeNvenc: vi.fn(),
	probeVaapi: vi.fn(),
	renderNodes: vi.fn(async (): Promise<string[]> => []),
	cardVendor: vi.fn(async () => ''),
	INTEL_VENDOR: '0x8086'
}));
const execFile = vi.hoisted(() => vi.fn<() => [Error | null, { stdout: string }?]>());

vi.mock('./hardware-accel.js', () => probes);
vi.mock('node:child_process', async (importOriginal) => ({
	...(await importOriginal<typeof import('node:child_process')>()),
	execFile: (_file: string, _args: string[], _options: unknown, done: unknown) =>
		(done as (error: Error | null, result?: { stdout: string }) => void)(...execFile())
}));

const { listGraphicsCards, parseNvidiaCards } = await import('./graphics-cards.js');
const settings = playbackSettingsSchema.parse({ transcodeGpuIndex: 1 });
const works = { works: true, lowPower: false, bFrames: false, tonemap: false, error: null };

afterEach(() => vi.clearAllMocks());

describe('listGraphicsCards', () => {
	it('names the NVIDIA cards and says which work', async () => {
		execFile.mockReturnValue([null, { stdout: '0, NVIDIA T400\n1, NVIDIA GeForce RTX 4060\n' }]);
		probes.probeNvenc.mockImplementation(async (_ffmpeg: string, index: number) =>
			index === 1 ? works : { ...works, works: false, error: 'unsupported device' }
		);
		expect(await listGraphicsCards(settings)).toMatchObject([
			{
				id: '0',
				name: 'NVIDIA T400',
				works: false,
				problem: 'encode',
				error: 'unsupported device'
			},
			{ id: '1', name: 'NVIDIA GeForce RTX 4060', works: true, problem: null }
		]);
	});

	it('lists the configured NVIDIA card without nvidia-smi, only when it works', async () => {
		execFile.mockReturnValue([new Error('ENOENT')]);
		probes.probeNvenc.mockResolvedValueOnce(works);
		expect(await listGraphicsCards(settings)).toMatchObject([{ encoder: 'nvenc', id: '1' }]);
		probes.probeNvenc.mockResolvedValueOnce({ ...works, works: false });
		expect(await listGraphicsCards(settings)).toEqual([]);
	});

	it('says when it may not open a card, without a test encode', async () => {
		execFile.mockReturnValue([new Error('ENOENT')]);
		probes.probeNvenc.mockResolvedValueOnce({ ...works, works: false });
		probes.renderNodes.mockResolvedValueOnce(['/dev/dri/renderD250']);
		expect(await listGraphicsCards(settings)).toMatchObject([
			{ encoder: 'vaapi', id: '/dev/dri/renderD250', works: false, problem: 'access' }
		]);
		expect(probes.probeVaapi).not.toHaveBeenCalled();
	});
});

describe('parseNvidiaCards', () => {
	it('ignores anything but cards', () => {
		expect(parseNvidiaCards('NVIDIA-SMI has failed\n\n 0, A, B \r\n')).toEqual([
			{ index: 0, name: 'A, B' }
		]);
	});
});
