import { createCipheriv } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { decryptAes128, SegmentKeys } from './segment-encryption';

const keysAfter = (...lines: string[]) => {
	const keys = new SegmentKeys();
	for (const line of lines) keys.add(line);
	return keys;
};
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
const ivOf = (keys: SegmentKeys, sequence = 0) => {
	const encryption = keys.forSegment(sequence);
	return encryption && 'iv' in encryption ? hex(encryption.iv) : encryption;
};

describe('SegmentKeys', () => {
	it('leaves segments without a key tag alone', () => {
		expect(new SegmentKeys().forSegment(1)).toBeUndefined();
	});

	it('takes the media sequence number as IV when the tag has none', () => {
		const keys = keysAfter('#EXT-X-KEY:METHOD=AES-128,URI="k"');

		expect(ivOf(keys, 1)).toBe('1'.padStart(32, '0'));
		expect(ivOf(keys, 0x1a2b3c4d5e)).toBe('1a2b3c4d5e'.padStart(32, '0'));
	});

	it('takes the IV of the tag, with a comma in a quoted address beside it', () => {
		const keys = keysAfter('#EXT-X-KEY:METHOD=AES-128,URI="k?a=1,2",IV=0XABC');

		expect(keys.forSegment(7)).toMatchObject({ uri: 'k?a=1,2' });
		expect(ivOf(keys, 7)).toBe('abc'.padStart(32, '0'));
	});

	it('ends the key at METHOD=NONE', () => {
		const keys = keysAfter('#EXT-X-KEY:METHOD=AES-128,URI="k"', '#EXT-X-KEY:METHOD=NONE');

		expect(keys.forSegment(1)).toBeUndefined();
	});

	it.each([
		['#EXT-X-KEY:METHOD=SAMPLE-AES,URI="k"', 'SAMPLE-AES', 'identity'],
		['#EXT-X-KEY:METHOD=AES-128,URI="k",KEYFORMAT="com.example.drm"', 'AES-128', 'com.example.drm'],
		['#EXT-X-KEY:METHOD=AES-128', 'AES-128', 'identity'],
		['#EXT-X-KEY:METHOD=AES-128,URI="k",IV=12', 'AES-128', 'identity']
	])('does not decrypt %s', (line, method, keyFormat) => {
		expect(keysAfter(line).forSegment(1)).toEqual({ unsupported: { method, keyFormat } });
	});

	const open = '#EXT-X-KEY:METHOD=AES-128,URI="k",KEYFORMAT="identity"';
	const drm = (method: string) =>
		`#EXT-X-KEY:METHOD=${method},URI="skd://a",KEYFORMAT="com.example.drm"`;

	it('takes the open key when a DRM key for AES-128 is offered beside it', () => {
		expect(keysAfter(drm('AES-128'), open).forSegment(1)).toMatchObject({ uri: 'k' });
		expect(keysAfter(open, drm('AES-128')).forSegment(1)).toMatchObject({ uri: 'k' });
	});

	it.each(['SAMPLE-AES', 'SAMPLE-AES-CTR', 'SOMETHING-NEW'])(
		'counts segments as protected when a key beside the open one says %s',
		(method) => {
			const expected = { unsupported: { method, keyFormat: 'com.example.drm' } };

			expect(keysAfter(drm(method), open).forSegment(1)).toEqual(expected);
			expect(keysAfter(open, drm(method)).forSegment(1)).toEqual(expected);
		}
	);
});

describe('decryptAes128', () => {
	const key = new Uint8Array(16).fill(1);
	const iv = new Uint8Array(16).fill(2);

	it('removes the padding', () => {
		const cipher = createCipheriv('aes-128-cbc', key, iv);
		const data = Buffer.concat([cipher.update('segment'), cipher.final()]);

		expect(Buffer.from(decryptAes128(data, key, iv)).toString()).toBe('segment');
	});

	it('throws on data that is not whole blocks', () => {
		expect(() => decryptAes128(new Uint8Array(17), key, iv)).toThrow();
	});
});
