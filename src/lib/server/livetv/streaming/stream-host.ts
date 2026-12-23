/**
 * What the logs may say of the address of a stream: its host. The rest can hold
 * the account of the viewer, as in `http://host/live/<user>/<password>/12.ts`.
 */
export function streamHost(url: string): string {
	return URL.parse(url)?.host ?? 'invalid URL';
}
