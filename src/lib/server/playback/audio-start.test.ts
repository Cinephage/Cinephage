import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const spawnMock = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ spawn: spawnMock }));

const { audioStartsLate, clearAudioStartCache } = await import('./audio-start.js');

function probeAnswers(text: string) {
	spawnMock.mockImplementation(() => {
		const proc = Object.assign(new EventEmitter(), { stdout: new EventEmitter() });
		queueMicrotask(() => {
			proc.stdout.emit('data', Buffer.from(text));
			proc.emit('close', 0);
		});
		return proc;
	});
}

beforeEach(() => {
	spawnMock.mockReset();
	clearAudioStartCache();
});

describe('audioStartsLate', () => {
	it('compares the first packet with where playback starts, probing once', async () => {
		probeAnswers('21.500000\n');
		expect(await audioStartsLate('/m.mkv', 1, 2, 0)).toBe(true);
		expect(await audioStartsLate('/m.mkv', 1, 2, 60)).toBe(false);
		expect(spawnMock).toHaveBeenCalledOnce();
	});

	it('accepts an ordinary small gap', async () => {
		probeAnswers('0.023000\n');
		expect(await audioStartsLate('/m.mkv', 1, 2, 0)).toBe(false);
	});

	it('changes nothing when the probe tells nothing or playback starts far in', async () => {
		probeAnswers('');
		expect(await audioStartsLate('/m.mkv', 1, 2, 0)).toBe(false);
		spawnMock.mockClear();
		expect(await audioStartsLate('/m.mkv', 1, 2, 3000)).toBe(false);
		expect(spawnMock).not.toHaveBeenCalled();
	});
});
