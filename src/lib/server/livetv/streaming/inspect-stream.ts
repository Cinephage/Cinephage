/**
 * Tells what a source sends by its first bytes. Its address and content type
 * often do not: panels send playlists as `text/html`, and answer 200 with a web
 * page, or with nothing at all, for a channel that is not there.
 */

const PROBE_MAX_BYTES = 8192;
const TS_SYNC_BYTE = 0x47;
const MAX_PLAYLIST_BYTES = 5 * 1024 * 1024;

export interface InspectedStream {
	/** `nothing`: an empty body or a page, where a stream was asked for */
	kind: 'playlist' | 'stream' | 'nothing';
	/** The whole body, the bytes that were looked at included */
	body: ReadableStream<Uint8Array> | null;
}

export async function inspectStream(
	response: Response,
	signal?: AbortSignal
): Promise<InspectedStream> {
	const { body } = response;
	const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
	if (contentType.includes('mpegurl') || contentType.includes('m3u8')) {
		return { kind: 'playlist', body };
	}
	if (!body) return { kind: 'nothing', body: null };

	const isText = /^text\/(html|xml)|^application\/(json|xml)/.test(contentType);
	const saysNothing =
		!contentType ||
		contentType.startsWith('text/plain') ||
		contentType.startsWith('application/octet-stream');
	if (!isText && !saysNothing) return { kind: 'stream', body };

	const [probe, rest] = body.tee();
	const reader = probe.getReader();
	const decoder = new TextDecoder();
	let firstByte: number | undefined;
	let bytesRead = 0;
	let prefix = '';
	const abort = () => void reader.cancel().catch(() => {});
	signal?.addEventListener('abort', abort, { once: true });
	try {
		while (bytesRead < PROBE_MAX_BYTES && !prefix.includes('#EXTM3U')) {
			const { done, value } = await reader.read();
			if (done) break;
			firstByte ??= value[0];
			const chunk = value.subarray(0, PROBE_MAX_BYTES - bytesRead);
			bytesRead += chunk.byteLength;
			prefix += decoder.decode(chunk, { stream: true });
			if (firstByte === TS_SYNC_BYTE) break;
		}
	} finally {
		signal?.removeEventListener('abort', abort);
		abort();
	}

	if (prefix.includes('#EXTM3U')) return { kind: 'playlist', body: rest };
	const isPage = firstByte !== TS_SYNC_BYTE && (isText || /^\s*[<{]/.test(prefix));
	return { kind: bytesRead === 0 || isPage ? 'nothing' : 'stream', body: rest };
}

export async function readPlaylist(
	body: ReadableStream<Uint8Array>,
	signal?: AbortSignal
): Promise<string> {
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let bytesRead = 0;
	let text = '';
	const abort = () => void reader.cancel().catch(() => {});
	signal?.addEventListener('abort', abort, { once: true });
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) return text + decoder.decode();
			bytesRead += value.byteLength;
			if (bytesRead > MAX_PLAYLIST_BYTES) {
				await reader.cancel();
				throw new Error('HLS playlist exceeds the maximum allowed size');
			}
			text += decoder.decode(value, { stream: true });
		}
	} finally {
		signal?.removeEventListener('abort', abort);
		reader.releaseLock();
	}
}

/** Whether a playlist lists a segment or a variant. */
export function hasEntries(playlist: string): boolean {
	return playlist.includes('#EXTM3U') && /^[^#\s]/m.test(playlist);
}
