/**
 * Encrypted HLS segments (RFC 8216, 4.3.2.4 and 5.2)
 *
 * Only AES-128 with a key that the playlist names openly is decrypted. Every
 * other scheme (SAMPLE-AES, the key formats of DRM systems) protects content,
 * and a source that uses one counts as one that cannot be played.
 */

import { createDecipheriv } from 'node:crypto';

export const AES_128_KEY_BYTES = 16;

export type SegmentEncryption =
	{ uri: string; iv: Uint8Array } | { unsupported: { method: string; keyFormat: string } };

interface KeyTag {
	method: string;
	uri?: string;
	iv?: string;
}

/** The attributes of a tag line, without the quotes around their values. */
export function parseHlsAttributes(line: string): Map<string, string> {
	const attributes = new Map<string, string>();
	for (const [, name, value] of line
		.slice(line.indexOf(':') + 1)
		.matchAll(/([A-Z0-9-]+)=("[^"]*"|[^,]*)/g)) {
		attributes.set(name, value.replace(/^"|"$/g, ''));
	}
	return attributes;
}

/** The `EXT-X-KEY` tags that apply to the segments that follow them. */
export class SegmentKeys {
	/** By key format: a playlist may offer the same segments under several */
	private readonly tags = new Map<string, KeyTag>();

	add(line: string): void {
		const attributes = parseHlsAttributes(line);
		const method = attributes.get('METHOD') ?? '';
		if (method === 'NONE') {
			this.tags.clear();
			return;
		}
		this.tags.set(attributes.get('KEYFORMAT') ?? 'identity', {
			method,
			uri: attributes.get('URI'),
			iv: attributes.get('IV')
		});
	}

	/** How the segment with this media sequence number is encrypted, if at all. */
	forSegment(sequence: number): SegmentEncryption | undefined {
		if (this.tags.size === 0) return undefined;

		const tag = this.tags.get('identity');
		// Keys offered side by side have to do the same to a segment. When one says
		// otherwise, the open key is not what these segments are encrypted with.
		const other = [...this.tags].find(([, { method }]) => method !== 'AES-128');
		if (!other && tag?.uri) {
			const iv = tag.iv === undefined ? sequenceIv(sequence) : parseIv(tag.iv);
			if (iv) return { uri: tag.uri, iv };
		}
		const [keyFormat, { method }] = other ?? (tag ? ['identity', tag] : [...this.tags][0]);
		return { unsupported: { method, keyFormat } };
	}
}

function parseIv(value: string): Uint8Array | null {
	const hex = /^0x([0-9a-f]{1,32})$/i.exec(value)?.[1];
	return hex ? Buffer.from(hex.padStart(32, '0'), 'hex') : null;
}

/** Without an IV attribute, the media sequence number as 16 big-endian bytes. */
function sequenceIv(sequence: number): Uint8Array {
	return Buffer.from(sequence.toString(16).padStart(32, '0'), 'hex');
}

/** AES-128 in CBC mode with PKCS7 padding; throws when the padding is wrong. */
export function decryptAes128(data: Uint8Array, key: Uint8Array, iv: Uint8Array): Uint8Array {
	const decipher = createDecipheriv('aes-128-cbc', key, iv);
	return new Uint8Array(Buffer.concat([decipher.update(data), decipher.final()]));
}
