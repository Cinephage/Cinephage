/**
 * The signed-in account's likes, per media kind, as one reactive client store.
 *
 * One GET per kind when a heart first renders; a toggle flips the set at once
 * and rolls back if the request fails. Components read `isLiked(kind, id)`
 * and call `toggleLike(kind, id)`.
 */
import { SvelteSet } from 'svelte/reactivity';
import { withBase } from '#lib/paths.js';

export const LIKE_KINDS = ['music-track', 'movie', 'series'] as const;
export type LikeKind = (typeof LIKE_KINDS)[number];

// One reactive set per kind, created up front: a read inside a template or
// derived must never create state (Svelte forbids that as an unsafe mutation).
const liked: Record<LikeKind, SvelteSet<string>> = {
	'music-track': new SvelteSet<string>(),
	movie: new SvelteSet<string>(),
	series: new SvelteSet<string>()
};
const loaded = new SvelteSet<string>();
const pending = new SvelteSet<string>();

function setFor(kind: LikeKind): SvelteSet<string> {
	return liked[kind];
}

/** Load the account's liked ids for a kind once per page session. */
export async function ensureLiked(kind: LikeKind): Promise<void> {
	if (loaded.has(kind)) return;
	loaded.add(kind);
	try {
		const response = await fetch(withBase(`/api/likes?kind=${encodeURIComponent(kind)}`));
		if (!response.ok) {
			loaded.delete(kind);
			return;
		}
		const body = (await response.json()) as { ids?: string[] };
		const set = setFor(kind);
		for (const id of body.ids ?? []) set.add(id);
	} catch {
		loaded.delete(kind);
	}
}

export function isLiked(kind: LikeKind, id: string): boolean {
	return setFor(kind).has(id);
}

export function isLikePending(kind: LikeKind, id: string): boolean {
	return pending.has(`${kind}:${id}`);
}

/** Flip the heart; returns the new state, or null when the request failed. */
export async function toggleLike(kind: LikeKind, id: string): Promise<boolean | null> {
	const key = `${kind}:${id}`;
	if (pending.has(key)) return null;
	const set = setFor(kind);
	const wasLiked = set.has(id);
	if (wasLiked) set.delete(id);
	else set.add(id);
	pending.add(key);
	try {
		const response = await fetch(withBase('/api/likes'), {
			method: wasLiked ? 'DELETE' : 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ kind, id })
		});
		if (!response.ok) throw new Error(`likes ${response.status}`);
		return !wasLiked;
	} catch {
		if (wasLiked) set.add(id);
		else set.delete(id);
		return null;
	} finally {
		pending.delete(key);
	}
}
