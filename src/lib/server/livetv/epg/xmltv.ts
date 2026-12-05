/** Parses provider XMLTV feeds and extracts localized text and DVR metadata. */

import { XMLParser } from 'fast-xml-parser';
import type { EpgDvrMetadata, EpgLocalizedText } from '#lib/types/livetv.js';

export function parseXmltv(xml: string) {
	return new XMLParser({
		ignoreAttributes: false,
		attributeNamePrefix: '@_',
		textNodeName: '#text',
		parseAttributeValue: false,
		trimValues: true,
		// Keep numeric episode labels and dates exactly as supplied (e.g. "007").
		tagValueProcessor: (tag, value) =>
			['episode-num', 'sub-title', 'date', 'premiere'].includes(tag) ? null : value
	}).parse(xml);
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
