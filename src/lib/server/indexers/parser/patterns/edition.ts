/**
 * Edition and special-flag patterns
 */

/**
 * Patterns for edition detection
 */
export const EDITION_PATTERNS: Array<{ pattern: RegExp; edition: string }> = [
	{ pattern: /\bdirector'?s?[\s._-]?cut\b/i, edition: "Director's Cut" },
	{ pattern: /\bfinal[\s._-]?cut\b/i, edition: 'Final Cut' },
	{ pattern: /\bextended[\s._-]?(?:cut|edition)?\b/i, edition: 'Extended' },
	{ pattern: /\bunrated\b/i, edition: 'Unrated' },
	{ pattern: /\btheatrical\b/i, edition: 'Theatrical' },
	{ pattern: /\bremastered\b/i, edition: 'Remastered' },
	{ pattern: /\bimax[\s._-]?enhanced\b/i, edition: 'IMAX Enhanced' },
	{ pattern: /\bimax\b/i, edition: 'IMAX' },
	{ pattern: /\bhybrid\b/i, edition: 'Hybrid' },
	{ pattern: /\bcriterion\b/i, edition: 'Criterion' },
	{ pattern: /\bspecial[\s._-]?edition\b/i, edition: 'Special Edition' },
	{ pattern: /\banniversary[\s._-]?edition\b/i, edition: 'Anniversary Edition' },
	{ pattern: /\bcollector'?s?[\s._-]?edition\b/i, edition: "Collector's Edition" },
	{ pattern: /\bultimate[\s._-]?edition\b/i, edition: 'Ultimate Edition' },
	{ pattern: /\bopen[\s._-]?matte\b/i, edition: 'Open Matte' }
];

/**
 * Special flag patterns
 */
export const FLAG_PATTERNS = {
	proper: /\bproper\b/i,
	repack: /\brepack\b/i,
	remux: /\bremux\b/i,
	is3d: /\b3d\b/i,
	hardcodedSubs: /\bhc\b|\bhardcoded\b|\bkorsub\b/i
};
