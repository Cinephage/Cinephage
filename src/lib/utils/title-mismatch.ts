import { comparableParts } from './shared-scripts.js';
import { titleWords } from './title-words.js';

function key(title: string): string {
	return titleWords(title.trim().replace(/^(?:the|an?)\s+/i, '')).join('');
}

/**
 * Whether two titles are certainly not the same name. Titles in different
 * scripts say nothing about each other, so they are not.
 */
export function areDifferentTitles(a: string, b: string): boolean {
	const parts = comparableParts(a, b);
	if (!parts) return false;
	const [left, right] = parts.map(key);
	return left !== '' && right !== '' && left !== right;
}
