import { XMLParser } from 'fast-xml-parser';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseXmltv, parseXmltvInPieces } from './xmltv.js';

const DECLARATION = '<?xml version="1.0" encoding="UTF-8"?>';
const CHANNEL = '<channel id="one.example"><display-name lang="en">One</display-name></channel>';
const PROGRAMME =
	'<programme start="20260101000000 +0000" stop="20260101010000 +0000" channel="one.example">' +
	'<title lang="en">News</title><episode-num system="xmltv_ns">007</episode-num></programme>';
const NEXT = '<programme channel="one.example"><title>Weather</title><date>0100</date></programme>';

/** A guide with `body` between two ordinary elements. */
const around = (body: string) =>
	`${DECLARATION}\n<tv generator-info-name="example">\n${CHANNEL}\n${body}\n${NEXT}\n</tv>\n`;

/** Documents that are parsed in pieces. */
const CUT: Record<string, string> = {
	'a plain guide': around(PROGRAMME),
	'no programme': `<tv>\n${CHANNEL}\n</tv>`,
	'one programme': `<tv>\n${PROGRAMME}\n</tv>`,
	'one channel and attributes on <tv>': `<tv date="20260101" source-info-url="a>b">${CHANNEL} </tv>`,
	'programmes before and between channels': `<tv>${PROGRAMME}\n${CHANNEL}\n${NEXT}\n${CHANNEL}</tv>`,
	'other elements below <tv>': around(
		'<generated>2026</generated><date>007</date><premiere>01</premiere><note/><note>x</note>'
	),
	'a byte order mark': '\uFEFF' + around(PROGRAMME),
	'a DOCTYPE with a system id': `${DECLARATION}\n<!DOCTYPE tv SYSTEM "xmltv.dtd">\n<tv>\n${PROGRAMME}\n</tv>`,
	'a DOCTYPE with > and [ in its ids': `<!DOCTYPE tv PUBLIC "-//a>[b//EN" 'x>[y.dtd'>\n<tv>\n${PROGRAMME}\n</tv>`,
	'processing instructions before the root': `${DECLARATION}\n<?xml-stylesheet href="a?>.xsl"?>\n<?style don?>\n<tv>\n${PROGRAMME}\n</tv>`,
	'XML 1.1, where a control character reference is allowed': `<?xml version="1.1"?>\n<tv>\n${CHANNEL}\n<programme><title>a&#1;b</title></programme>\n</tv>`,
	'comments around the root and between elements': `<!-- <tv> -->\n<tv>\n<!-- </programme> </tv> <programme> " -->\n${PROGRAMME}\n<!---->\n</tv>\n<!-- </tv> -->\n`,
	'a comment inside an element': around(
		'<programme><title>a<!-- </programme> " --> b</title></programme>'
	),
	'a CDATA section with end tags': around(
		'<programme><desc><![CDATA[</programme></tv> > <!-- " ]]></desc></programme>'
	),
	'> and /> in attribute values': around(
		`<programme a="x>" b='/>' c="'>" d='">' e="</programme>"><title>t</title></programme>`
	),
	'a value ending in a slash before >': around(
		'<programme channel="a/"><title>t</title></programme>'
	),
	'self-closing elements': around(
		'<channel id="a"/><channel id="b" /><programme/><programme a="/" ></programme><programme><icon src="x/"/></programme>'
	),
	'an element inside one of the same name': around(
		'<programme><programme><programme/></programme><title>t</title></programme>'
	),
	'CRLF and lone CR': around(PROGRAMME).replace(/\n/g, '\r\n') + '\r',
	'CR inside text': around('<programme><desc>a\r\nb\rc</desc></programme>'),
	'entities and character references': around(
		'<programme a="&quot;&gt;&#x41;"><title>&amp;lt; &lt;x&gt; &#228; &unknown;</title></programme>'
	),
	'tabs and space in tags': around(
		'<programme\ta="1"\n\tb="2"\t><title\t>t</title\n></programme >'
	),
	'namespaced and dotted names': around('<x:extra x:a="1"><x:y.z-1/></x:extra>'),
	'mixed content': around('<programme><desc>a<br/>b<i>c</i>d</desc></programme>'),
	'space before the end of </tv>': `<tv >${CHANNEL}</tv >  \n`,
	// Without the second instruction the reference in the title is read differently.
	'an XML version set by an instruction that is neither first nor last': `<?x?><?a version="1.1"?><?b?>\n<tv>\n<channel/>\n<programme><title>a&#1;b</title></programme>\n</tv>`,
	'names that only resemble reserved ones': around(
		'<constructors/><x:prototype>1</x:prototype><Constructor/><programme __proto__="1" constructor="2"/>'
	),
	'elements nested as deeply as the parser allows': around('<a>'.repeat(100) + '</a>'.repeat(100))
};

const entityDocument =
	`<!DOCTYPE tv [<!ENTITY e "${'x'.repeat(1000)}">]>\n<tv>\n` +
	'<programme><title>&e;</title></programme>\n'.repeat(150) +
	'</tv>';

/** Documents that are parsed whole: something in them could parse differently in pieces. */
const WHOLE: Record<string, string> = {
	'an empty string': '',
	'white space only': ' \n ',
	'an empty <tv/>': `${DECLARATION}<tv/>`,
	'an empty <tv /> with more behind it': '<tv />\n<other/>',
	'another root': `<guide>${PROGRAMME}</guide>`,
	'a root that only starts like tv': `<tvx>${PROGRAMME}</tvx>`,
	'no XML': 'Not found',
	'text before the root': `error\n<tv>${PROGRAMME}</tv>`,
	'a second root': `<tv>${PROGRAMME}</tv><tv>${PROGRAMME}</tv>`,
	'text after the root': `<tv>${PROGRAMME}</tv>end`,
	'the root closed by another name': `<tv>${PROGRAMME}</guide>`,
	'text directly below <tv>': around('7'),
	'text between the last element and </tv>': `<tv>${PROGRAMME}tail</tv>`,
	'CDATA directly below <tv>': around('<![CDATA[ x ]]>'),
	'a processing instruction between elements': around('<?pi a="1"?>'),
	'a processing instruction inside an element': around(
		'<programme><?pi </programme> ?></programme>'
	),
	'a DOCTYPE inside the root': around('<!DOCTYPE tv>'),
	'two DOCTYPEs': `<!DOCTYPE tv><!DOCTYPE tv>\n<tv>\n${PROGRAMME}\n</tv>`,
	'another declaration': around('<!ELEMENT a>'),
	'a DOCTYPE with entities of its own': `<!DOCTYPE tv [<!ENTITY who "World">]>\n<tv>\n<programme><title>&who;</title></programme>\n${NEXT}\n</tv>`,
	'a DOCTYPE with an internal subset': `<!DOCTYPE tv [<!ELEMENT tv ANY>]>\n<tv>\n${PROGRAMME}\n</tv>`,
	'more entity expansion than one parse allows': entityDocument,
	'end tags that do not match': around('<programme><title>t</channel></programme>'),
	'an end tag too many': around('</programme>'),
	'an element that is never closed': around('<programme>'),
	'an unterminated comment': around('<!-- '),
	'an unterminated CDATA section': around('<programme><![CDATA[x</programme>'),
	'an unterminated attribute': around('<programme a="></programme>'),
	'a bare <': around('<programme><desc>1 < 2</desc></programme>'),
	'a name the cutter does not know': around('<émission>t</émission>'),
	'a reserved name': around('<constructor/>'),
	'too deeply nested elements': around('<a>'.repeat(101) + '</a>'.repeat(101)),
	'very long instructions before the root': `<?x ${'a="b" '.repeat(200)}?>\n<tv>\n${CHANNEL}\n${NEXT}\n</tv>`
};

const PIECE_LENGTHS = [1, 100, undefined];

/** The new function must give what the old one gives, errors included. */
async function expectSameAsWhole(xml: string, pieceLength?: number) {
	let expected: unknown;
	try {
		expected = parseXmltv(xml);
	} catch (error) {
		await expect(parseXmltvInPieces(xml, pieceLength), xml).rejects.toThrow(
			(error as Error).message
		);
		return;
	}
	const actual = await parseXmltvInPieces(xml, pieceLength);
	expect(actual, xml).toStrictEqual(expected);
	// toStrictEqual does not compare the order of keys.
	expect(JSON.stringify(actual)).toBe(JSON.stringify(expected));
}

/** Everything the XML parser is given for this document, cut as finely as possible. */
async function parserInputs(xml: string) {
	const parse = vi.spyOn(XMLParser.prototype, 'parse');
	await parseXmltvInPieces(xml, 1).catch(() => {});
	const inputs = parse.mock.calls.map(([input]) => input);
	parse.mockRestore();
	return inputs;
}

/** How the document was given to the XML parser. */
async function parsedAs(xml: string) {
	const inputs = await parserInputs(xml);
	const whole = inputs.filter((input) => input === xml).length;
	// A second parse of the whole document would hold the event loop twice.
	if (whole > 1) return `whole, ${whole} times`;
	return inputs.at(-1) === xml ? 'whole' : inputs.length > 1 ? 'pieces' : 'one piece';
}

/** Seeded, so that a failing document can be made again. */
function random(seed: number) {
	return (below: number) => {
		seed = (seed * 48271) % 2147483647;
		return seed % below;
	};
}

const PARTS = [
	CHANNEL,
	PROGRAMME,
	NEXT,
	'\n',
	'\r\n\t',
	'<!-- </programme> " \' -->',
	'<programme/>',
	'<channel id="a>b" />',
	'<programme a=\'/>\' b="&lt;"><desc><![CDATA[</programme>>]]></desc></programme>',
	'<programme><programme></programme></programme>',
	'<other>1</other>',
	'<other a="1"> 2 </other>',
	'<date>007</date>',
	'<programme>t<!---->u<sub-title>01</sub-title></programme>'
];
const RARE_PARTS = ['text', '<![CDATA[y]]>', '<?pi?>', '</other>', '<other>', '<!-- ', '"', '>'];
const PROLOGS = [
	'',
	DECLARATION,
	'\uFEFF<?xml version="1.1"?>',
	'<!DOCTYPE tv SYSTEM "xmltv.dtd">',
	'<!-- guide -->\n'
];

function compose(seed: number) {
	const next = random(seed);
	const pick = (list: string[]) => list[next(list.length)];
	const body = Array.from({ length: next(12) }, () => pick(next(25) ? PARTS : RARE_PARTS));
	return `${pick(PROLOGS)}<tv${next(2) ? ' a="1"' : ''}>${body.join('')}</tv>${next(5) ? '' : '\n'}`;
}

/** The same document with one character removed, doubled or replaced. */
function damage(xml: string, seed: number) {
	const next = random(seed);
	const at = next(xml.length);
	const insert = ['', xml[at] + xml[at], '<', '>', '"', '/', '!', '?', '-', ']'][next(10)];
	return xml.slice(0, at) + insert + xml.slice(at + 1);
}

describe('parseXmltvInPieces', () => {
	afterEach(() => vi.restoreAllMocks());

	it.each(Object.entries(CUT))('parses %s in pieces, with the same result', async (_name, xml) => {
		for (const pieceLength of PIECE_LENGTHS) await expectSameAsWhole(xml, pieceLength);
		expect(await parsedAs(xml)).toBe('pieces');
	});

	it.each(Object.entries(WHOLE))('parses %s whole', async (_name, xml) => {
		for (const pieceLength of PIECE_LENGTHS) await expectSameAsWhole(xml, pieceLength);
		expect(await parsedAs(xml)).toBe('whole');
	});

	it('gives up at the depth the parser refuses, not at the end of the element', async () => {
		const xml = WHOLE['too deeply nested elements'];
		// The channel before it is one piece; nothing of the nest becomes one.
		expect(await parserInputs(xml)).toEqual([expect.not.stringContaining('<a>'), xml]);
	});

	const reserved = ['constructor', 'prototype', '__proto__'].flatMap((name) =>
		[
			['self-closing', `<programme><${name}/></programme>`],
			['with space before />', `<programme><${name} /></programme>`],
			['nested', `<programme><title><${name}>t</${name}></title><b/></programme>`],
			['below <tv>', `<${name}>t</${name}>`],
			['self-closing below <tv>', `<${name}/>`]
		].map(([form, body]) => [name, form, body])
	);

	it.each(reserved)(
		'gives up at the reserved name %s, %s, not at the end of the element',
		async (name, _form, body) => {
			const xml = around(body);
			expect(() => parseXmltv(xml)).toThrow('reserved');
			await expectSameAsWhole(xml, 1);
			// The channel before it is one piece; nothing with the name becomes one.
			expect(await parserInputs(xml)).toEqual([expect.not.stringContaining(name), xml]);
		}
	);

	it('gives the same result for a document cut off at any position', async () => {
		const xml = ['a comment inside an element', '> and /> in attribute values', 'CR inside text']
			.map((name) => CUT[name])
			.concat(CUT['a CDATA section with end tags'], CUT['processing instructions before the root']);
		for (const document of xml) {
			for (let end = 0; end < document.length; end++) {
				await expectSameAsWhole(document.slice(0, end), 1);
			}
		}
	});

	it('gives the same result for composed and damaged documents', async () => {
		let inPieces = 0;
		for (let seed = 1; seed <= 600; seed++) {
			const xml = compose(seed);
			await expectSameAsWhole(xml, 1 + (seed % 3) * 60);
			if ((await parsedAs(xml)) === 'pieces') inPieces++;
			for (let variant = 1; variant <= 5; variant++) {
				await expectSameAsWhole(damage(xml, seed * 10 + variant), 1);
			}
		}
		// The comparison means something only if many of them were really cut.
		expect(inPieces).toBeGreaterThan(300);
	});

	it('lets other work run after each time slice, not after each piece', async () => {
		const xml = `<tv>${PROGRAMME.repeat(2000)}</tv>`;
		let turn = 0;
		let running = true;
		const count = () => {
			turn++;
			if (running) setImmediate(count);
		};
		setImmediate(count);
		// The clock is a variable: every parser call costs 4 ms.
		let clock = 0;
		vi.spyOn(performance, 'now').mockImplementation(() => clock);
		const parse = XMLParser.prototype.parse;
		const turns: number[] = [];
		vi.spyOn(XMLParser.prototype, 'parse').mockImplementation(function (this: XMLParser, ...args) {
			clock += 4;
			turns.push(turn);
			return parse.apply(this, args);
		});

		await parseXmltvInPieces(xml);
		running = false;

		const piecesPerTurn = [...new Set(turns)].map((t) => turns.filter((x) => x === t).length);
		expect(piecesPerTurn.length).toBeGreaterThan(2);
		// Three pieces make 12 ms, over the slice of 10 ms. The last turn has the rest.
		expect(piecesPerTurn.slice(0, -1)).toEqual(piecesPerTurn.slice(0, -1).map(() => 3));
	});
});
