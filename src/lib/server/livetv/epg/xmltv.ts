/** Parses provider XMLTV feeds and extracts localized text and DVR metadata. */

import { XMLParser } from 'fast-xml-parser';
import type { EpgDvrMetadata, EpgLocalizedText } from '#lib/types/livetv.js';

function createXmltvParser() {
	return new XMLParser({
		ignoreAttributes: false,
		attributeNamePrefix: '@_',
		textNodeName: '#text',
		parseAttributeValue: false,
		trimValues: true,
		// Keep numeric episode labels and dates exactly as supplied (e.g. "007").
		tagValueProcessor: (tag, value) =>
			['episode-num', 'sub-title', 'date', 'premiere'].includes(tag) ? null : value
	});
}

export function parseXmltv(xml: string) {
	return createXmltvParser().parse(xml);
}

/**
 * Time worked on a guide before other work gets a turn. A request needs a dozen
 * turns or more, so this has to stay small.
 */
const XMLTV_SLICE_MS = 10;

/** Text parsed in one call: small enough to take about one time slice or less. */
const XMLTV_PIECE_CHARS = 32 * 1024;

/** Returns a function to await between two steps of work on a guide. */
export function createXmltvPause() {
	let since = performance.now();
	return async () => {
		if (performance.now() - since < XMLTV_SLICE_MS) return;
		await new Promise<void>((resolve) => setImmediate(resolve));
		since = performance.now();
	};
}

/** Instructions before the root are repeated per piece; an XML declaration is far shorter. */
const XMLTV_MAX_INSTRUCTION_CHARS = 1024;

/** The parser's default maxNestedTags: it throws on more open elements below <tv>. */
const XMLTV_MAX_NESTED_TAGS = 100;

/**
 * Element names the parser throws on, matched exactly; attribute names get their
 * prefix first and pass. A copy of criticalProperties in the util.js of
 * fast-xml-parser, which the package does not export.
 */
const XMLTV_RESERVED_NAMES = new Set(['__proto__', 'constructor', 'prototype']);

// What may stand before the root: white space, comments, processing
// instructions and a DOCTYPE without an internal subset, so without entities.
const PROLOG =
	/\s+|<!--[\s\S]*?-->|<\?[A-Za-z_][\w.:-]*(?=\s|\?>)[^"'?]*(?:(?:"[^"]*"|'[^']*'|\?(?!>))[^"'?]*)*\?>|<!DOCTYPE(?:[^<>["']|"[^"]*"|'[^']*')*>/y;
const ROOT = /<tv(?=[\s>])[^"'>]*(?:(?:"[^"]*"|'[^']*')[^"'>]*)*>/y;
// A comment, a CDATA section, an end tag (group 1) or a start tag (group 2).
const MARKUP =
	/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\/([^>]*)>|<([A-Za-z_][\w.:-]*)(?=\s|\/?>)[^"'>]*(?:(?:"[^"]*"|'[^']*')[^"'>]*)*>/y;
const EPILOGUE = /\s+|<!--[\s\S]*?-->/y;

function matchAt(pattern: RegExp, text: string, index: number): RegExpExecArray | null {
	pattern.lastIndex = index;
	return pattern.exec(text);
}

/**
 * Cuts an XMLTV document between the elements directly below <tv> and yields
 * documents which, parsed one by one, hold those elements in their order. Throws
 * on anything that might not parse the same way in pieces.
 */
function* xmltvPieces(xml: string, pieceLength: number): Generator<string> {
	const giveUp = () => new Error('Cannot cut this XMLTV document');
	let position = 0;
	// Repeated before every later piece: they set the XML version of the parser.
	let instructions = '';
	for (let match; (match = matchAt(PROLOG, xml, position)); position = PROLOG.lastIndex) {
		if (match[0].startsWith('<?')) instructions += match[0];
	}
	if (instructions.length > XMLTV_MAX_INSTRUCTION_CHARS) throw giveUp();
	const root = matchAt(ROOT, xml, position)?.[0];
	if (!root || root.endsWith('/>')) throw giveUp();
	position += root.length;

	const open: string[] = [];
	let pieceStart = 0;
	const piece = (end: number) =>
		(pieceStart ? `${instructions}<tv>` : '') + xml.slice(pieceStart, end) + '</tv>';

	for (;;) {
		const next = xml.indexOf('<', position);
		if (next < 0) throw giveUp();
		// Text directly below <tv> is joined into one value across the document.
		if (!open.length && xml.slice(position, next).trim()) throw giveUp();
		const match = matchAt(MARKUP, xml, next);
		if (!match) throw giveUp();
		const [markup, endName, startName] = match;
		position = next + markup.length;

		if (endName !== undefined) {
			const name = endName.trim();
			if (!open.length) {
				if (name !== 'tv') throw giveUp();
				while (matchAt(EPILOGUE, xml, position)) position = EPILOGUE.lastIndex;
				if (position !== xml.length) throw giveUp();
				return yield piece(next);
			}
			// The parser does not compare the names, so it would accept this.
			if (name !== open.pop()) throw giveUp();
		} else if (startName !== undefined) {
			// As below: the parser throws here, so do not walk to the end of the element.
			if (XMLTV_RESERVED_NAMES.has(startName)) throw giveUp();
			// Give up here, not after walking to the end of the element without a pause.
			if (!markup.endsWith('/>') && open.push(startName) > XMLTV_MAX_NESTED_TAGS) throw giveUp();
		} else {
			if (!open.length && markup.startsWith('<![')) throw giveUp();
			continue;
		}

		if (!open.length && position - pieceStart >= pieceLength) {
			yield piece(position);
			pieceStart = position;
		}
	}
}

/**
 * Same result as parseXmltv, but lets other work run in between: parsing a large
 * guide takes seconds. A document that cannot safely be cut is parsed whole.
 */
export async function parseXmltvInPieces(xml: string, pieceLength = XMLTV_PIECE_CHARS) {
	const parser = createXmltvParser();
	const pause = createXmltvPause();
	const children = new Map<string, unknown[]>();
	const attributes: [string, unknown][] = [];
	let result: ReturnType<typeof parseXmltv>;
	try {
		for (const piece of xmltvPieces(xml, pieceLength)) {
			const parsed = parser.parse(piece);
			result ??= parsed;
			// An empty <tv> is parsed to '', which has no entries.
			for (const [key, value] of Object.entries(parsed.tv)) {
				if (key.startsWith('@_')) {
					attributes.push([key, value]);
					continue;
				}
				let values = children.get(key);
				if (!values) children.set(key, (values = []));
				for (const item of Array.isArray(value) ? value : [value]) values.push(item);
			}
			await pause();
		}
	} catch {
		// Let the whole document give its own result or error.
		return parseXmltv(xml);
	}

	// The shape the parser gives: one element is a value, several are an array,
	// and the attributes of <tv> come last.
	if (children.size) {
		result.tv = Object.fromEntries([
			...[...children].map(([key, values]) => [key, values.length === 1 ? values[0] : values]),
			...attributes
		]);
	}
	return result;
}

function xmltvElements(value: unknown): unknown[] {
	return Array.isArray(value) ? value : value == null ? [] : [value];
}

function xmltvAttribute(value: unknown, name: string): string | undefined {
	const attribute =
		value && typeof value === 'object' ? (value as Record<string, unknown>)[`@_${name}`] : null;
	return typeof attribute === 'string' ? attribute.trim() || undefined : undefined;
}

function xmltvText(value: unknown): string | null {
	if (typeof value === 'string') return value;
	if (value && typeof value === 'object' && '#text' in value && value['#text'] != null) {
		return String(value['#text']);
	}
	return null;
}

export function extractXmltvTexts(value: unknown): EpgLocalizedText[] {
	if (!value) return [];
	return xmltvElements(value).flatMap((element) => {
		const text = xmltvText(element);
		return text == null
			? []
			: [{ lang: xmltvAttribute(element, 'lang')?.toLowerCase() ?? null, text }];
	});
}

export function extractXmltvDvrMetadata(
	programme: Record<string, unknown>
): EpgDvrMetadata | undefined {
	const metadata: EpgDvrMetadata = {};
	const episodeNumbers = xmltvElements(programme['episode-num']).flatMap((element) => {
		const value = xmltvText(element);
		if (!value) return [];
		const system = xmltvAttribute(element, 'system');
		return [system ? { system, value } : { value }];
	});
	if (episodeNumbers.length > 0) metadata.episodeNumbers = episodeNumbers;

	const episodeTitles = extractXmltvTexts(programme['sub-title']).filter(({ text }) => text !== '');
	if (episodeTitles.length > 0) metadata.episodeTitles = episodeTitles;

	const date = xmltvText(programme.date);
	if (date) metadata.date = date;

	const previouslyShown = programme['previously-shown'];
	if (previouslyShown != null) {
		metadata.previouslyShown = {
			start: xmltvAttribute(previouslyShown, 'start'),
			channel: xmltvAttribute(previouslyShown, 'channel')
		};
	}

	const premiere = programme.premiere;
	if (premiere != null) {
		metadata.premiere = {
			lang: xmltvAttribute(premiere, 'lang')?.toLowerCase() ?? null,
			text: xmltvText(premiere) ?? ''
		};
	}
	if (programme.new != null) metadata.new = true;

	return Object.keys(metadata).length > 0 ? metadata : undefined;
}
