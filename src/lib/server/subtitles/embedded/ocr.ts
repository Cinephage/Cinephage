/**
 * OCR of subtitle bitmaps with the Tesseract command line.
 *
 * One Tesseract process reads a list of images (one path per line) and
 * prints their text separated by form feeds, so the model loads once per
 * batch instead of once per cue. Batches run in parallel, one thread each.
 */

import { execFile } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { promisify } from 'node:util';

import { canonicalizeLanguageTag } from '#lib/shared/languages.js';

const execFileAsync = promisify(execFile);

const TESSERACT_TIMEOUT_MS = 600_000;
const TESSERACT_MAX_BUFFER = 32 * 1024 * 1024;
const MAX_PARALLEL_BATCHES = 4;

/** Tesseract traineddata names by base language tag. */
const TESSERACT_LANGUAGES: Record<string, string> = {
	ar: 'ara',
	bg: 'bul',
	cs: 'ces',
	da: 'dan',
	de: 'deu',
	el: 'ell',
	en: 'eng',
	es: 'spa',
	et: 'est',
	fi: 'fin',
	fr: 'fra',
	he: 'heb',
	hr: 'hrv',
	hu: 'hun',
	id: 'ind',
	it: 'ita',
	ja: 'jpn',
	ko: 'kor',
	lt: 'lit',
	lv: 'lav',
	nl: 'nld',
	no: 'nor',
	nb: 'nor',
	pl: 'pol',
	pt: 'por',
	ro: 'ron',
	ru: 'rus',
	sk: 'slk',
	sl: 'slv',
	sr: 'srp',
	sv: 'swe',
	th: 'tha',
	tr: 'tur',
	uk: 'ukr',
	vi: 'vie'
};

function tesseractPath(): string {
	return process.env.TESSERACT_PATH || 'tesseract';
}

/** The Tesseract model for a subtitle language, or null when there is none. */
export function tesseractLanguageFor(tag: string): string | null {
	const canonical = canonicalizeLanguageTag(tag);
	if (!canonical) return null;
	if (canonical === 'zh-Hant') return 'chi_tra';
	if (canonical.startsWith('zh')) return 'chi_sim';
	return TESSERACT_LANGUAGES[canonical.split('-')[0]] ?? null;
}

let installedLanguages: Promise<Set<string>> | null = null;

/** Models Tesseract has installed; empty when Tesseract itself is missing. */
export function getInstalledTesseractLanguages(): Promise<Set<string>> {
	installedLanguages ??= execFileAsync(tesseractPath(), ['--list-langs'], { timeout: 10_000 })
		.then(
			({ stdout }) =>
				new Set(
					stdout
						.split(/\r?\n/)
						.slice(1)
						.map((l) => l.trim())
						.filter(Boolean)
				)
		)
		.catch(() => new Set<string>());
	return installedLanguages;
}

/** Forget the cached model list (tests, or after installing a model). */
export function resetTesseractLanguageCache(): void {
	installedLanguages = null;
}

/**
 * Text of each image, in order. Throws when Tesseract fails or returns a
 * different number of pages than images.
 */
export async function ocrImages(
	listDir: string,
	imagePaths: string[],
	language: string,
	writeList: (path: string, content: string) => Promise<void>
): Promise<string[]> {
	if (imagePaths.length === 0) return [];
	const batches = Math.min(MAX_PARALLEL_BATCHES, Math.max(1, availableParallelism() - 1));
	const size = Math.ceil(imagePaths.length / batches);
	const chunks: string[][] = [];
	for (let i = 0; i < imagePaths.length; i += size) chunks.push(imagePaths.slice(i, i + size));

	const results = await Promise.all(
		chunks.map(async (chunk, n) => {
			const listPath = `${listDir}/list-${n}.txt`;
			await writeList(listPath, chunk.join('\n') + '\n');
			const { stdout } = await execFileAsync(
				tesseractPath(),
				[listPath, 'stdout', '-l', language, '--psm', '6'],
				{
					timeout: TESSERACT_TIMEOUT_MS,
					maxBuffer: TESSERACT_MAX_BUFFER,
					env: { ...process.env, OMP_THREAD_LIMIT: '1' }
				}
			);
			return splitPages(stdout, chunk.length);
		})
	);
	return results.flat();
}

/** Tesseract ends every page but the last with a form feed. */
export function splitPages(stdout: string, expected: number): string[] {
	const pages = stdout.split('\f');
	if (pages.length === expected + 1 && pages[expected].trim() === '') pages.pop();
	if (pages.length !== expected) {
		throw new Error(`Tesseract returned ${pages.length} pages for ${expected} images`);
	}
	return pages;
}

const FRENCH_WORD_I_FIXES: Array<[RegExp, string]> = [
	// "II y a", "IIs", "IIe" — a capital L-less "Il" read as two capital i.
	[/\bII(s?)\b/g, 'Il$1'],
	[/\bIIe(s?)\b/g, 'Ile$1'],
	// French has no "I'": it is "l'" ("I'homme" -> "l'homme").
	[/\bI'(?=[a-zà-öø-ÿ])/g, "l'"]
];

const ENGLISH_WORD_I_FIXES: Array<[RegExp, string]> = [
	// A lone lowercase L is the pronoun ("l think", "...l'm sorry").
	[/(?<![\p{L}\p{N}'])l(?![\p{L}\p{N}'])/gu, 'I'],
	[/(?<![\p{L}\p{N}])l'(m|ll|ve|d)\b/gu, "I'$1"]
];

/**
 * Fix what Tesseract commonly gets wrong on subtitle bitmaps and drop
 * lines with no letter or digit (specks read as punctuation).
 */
export function cleanOcrText(text: string, languageTag: string): string {
	const base = (canonicalizeLanguageTag(languageTag) ?? '').split('-')[0];
	const lines = text
		.replace(/[‘’ʼ]/g, "'")
		.replace(/[“”]/g, '"')
		.replace(/[—–]/g, '-')
		.split(/\r?\n/)
		.map((line) =>
			line
				// "|" is a capital i at the start of a word, an l inside one.
				.replace(/(?<![\p{L}\p{N}])\|/gu, 'I')
				.replace(/\|/g, 'l')
				.replace(/\s{2,}/g, ' ')
				.trim()
		)
		.filter((line) => /[\p{L}\p{N}]/u.test(line));

	const fixes = base === 'fr' ? FRENCH_WORD_I_FIXES : base === 'en' ? ENGLISH_WORD_I_FIXES : [];
	return lines
		.map((line) =>
			fixes.reduce((acc, [pattern, replacement]) => acc.replace(pattern, replacement), line)
		)
		.join('\n');
}
