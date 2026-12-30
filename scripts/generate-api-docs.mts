/**
 * Generate the OpenAPI document from the route handlers themselves.
 *
 * Reads every src/routes/api/**\/+server.ts and pulls: exported HTTP methods, the doc
 * comment above each one, path and query parameters (typed from the query zod schema
 * when one is used, otherwise inferred from how the handler reads the value), the zod
 * schema a body is parsed with, the auth helper it calls, and the status codes it
 * returns. Response bodies with a known shape live in scripts/api-response-schemas.json
 * keyed by "METHOD /path".
 *
 *   npx tsx scripts/generate-api-docs.mts --out ../docs/static/openapi.json
 *
 * Exits non-zero when the number of endpoints with a summary drops below
 * scripts/api-coverage.json, or when the number of undocumented endpoints grows,
 * so a new undocumented route is caught in the docs run.
 */
import ts from 'typescript';
import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import * as schemaModule from '../src/lib/validation/schemas.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const ROUTES = join(ROOT, 'src/routes/api');
const OVERLAY = join(HERE, 'api-response-schemas.json');
const COVERAGE = join(HERE, 'api-coverage.json');
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const;

type Param = {
	name: string;
	in: 'path' | 'query';
	required: boolean;
	schema: Record<string, unknown>;
};
type Status = { code: number; description: string };

type JsonSchema = Record<string, unknown> & {
	properties?: Record<string, JsonSchema>;
	required?: string[];
	$defs?: Record<string, JsonSchema>;
	definitions?: Record<string, JsonSchema>;
	items?: JsonSchema;
	$ref?: string;
};

type Endpoint = {
	path: string;
	method: (typeof METHODS)[number];
	tag: string;
	summary: string;
	description: string;
	admin: boolean;
	arrCompat: boolean;
	params: Param[];
	bodySchemaName?: string;
	bodySchema?: unknown;
	statuses: Status[];
};

const STATUS_TEXT: Record<number, string> = {
	200: 'OK',
	201: 'Created',
	202: 'Accepted',
	204: 'No content',
	304: 'Not modified',
	400: 'Bad request - validation failed',
	401: 'Not authenticated',
	403: 'Authenticated but not allowed',
	404: 'Not found',
	405: 'Method not allowed',
	409: 'Conflict',
	413: 'Payload too large',
	422: 'Unprocessable entity',
	429: 'Rate limited',
	500: 'Server error',
	502: 'Upstream fetch failed',
	503: 'Service unavailable'
};

function cli(flag: string): string | undefined {
	const i = process.argv.indexOf(flag);
	return i === -1 ? undefined : process.argv[i + 1];
}

function walk(dir: string, out: string[] = []): string[] {
	for (const entry of readdirSync(dir)) {
		const full = join(dir, entry);
		if (statSync(full).isDirectory()) walk(full, out);
		else if (entry === '+server.ts') out.push(full);
	}
	return out;
}

function routePath(file: string): string {
	const rel = file.slice(join(ROOT, 'src/routes').length).replace(/\/\+server\.ts$/, '');
	const normalized = rel
		.replace(/\[\[\.{3}([^\]]+)\]\]/g, '{$1}')
		.replace(/\[\.{3}([^\]]+)\]/g, '{$1}')
		.replace(/\[([^\]]+)\]/g, '{$1}');
	return normalized === '' ? '/' : normalized;
}

function tagFor(route: string): string {
	const parts = route.split('/').filter((p) => p && !p.startsWith('{'));
	const second = parts[1] ?? 'root';
	const third = parts[2];
	const multi = ['library', 'settings', 'livetv'];
	return multi.includes(second) && third ? `${second}/${third}` : second;
}

function docComment(node: ts.Node, text: string): string[] {
	const ranges = ts.getLeadingCommentRanges(text, node.getFullStart()) ?? [];
	const last = ranges.filter((r) => r.kind === ts.SyntaxKind.MultiLineCommentTrivia).pop();
	if (!last) return [];
	return text
		.slice(last.pos + 3, last.end - 2)
		.split('\n')
		.map((line) => line.replace(/^\s*\*?\s?/, '').trimEnd());
}

function summarise(comment: string[]): { summary: string; description: string } {
	const lines = comment.map((l) => l.trim());
	while (lines.length && !lines[0]) lines.shift();
	const title = lines[0]?.match(/^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+\/\S*(.*)$/);
	if (title) {
		// "GET /api/x - what it does" is a description, "GET /api/x?id=1" alone is not.
		const [, text] = title[1].match(/^\s*[-\u2013\u2014:]\s+(.+)$/) ?? [];
		if (!text) lines.shift();
		else lines[0] = text;
		if (text) {
			// Take the whole sentence when it goes on over the next lines.
			while (lines[1] && !lines[1].startsWith('@') && !/[.!?:]$/.test(lines[0]))
				lines.splice(0, 2, `${lines[0]} ${lines[1]}`);
			const end = lines[0].search(/[.!?](?=\s+[A-Z])/);
			if (end !== -1)
				lines.splice(0, 1, lines[0].slice(0, end + 1), lines[0].slice(end + 1).trim());
			lines[0] = lines[0][0].toUpperCase() + lines[0].slice(1);
		}
	}
	const cleaned = lines.filter(Boolean);
	return { summary: cleaned[0] ?? '', description: cleaned.slice(1).join(' ') };
}

function statusesIn(body: string): Status[] {
	const codes = new Set<number>();
	for (const m of body.matchAll(/status:\s*(\d{3})/g)) codes.add(Number(m[1]));
	if (!codes.size) codes.add(200);
	return [...codes]
		.sort((a, b) => a - b)
		.map((code) => ({ code, description: STATUS_TEXT[code] ?? '' }));
}

function jsonSchemaOf(candidate: unknown): JsonSchema | undefined {
	if (!candidate || typeof candidate !== 'object' || !('safeParse' in candidate)) return undefined;
	try {
		return z.toJSONSchema(candidate as z.ZodType, {
			io: 'input',
			target: 'draft-2020-12',
			unrepresentable: 'any'
		}) as JsonSchema;
	} catch {
		return undefined;
	}
}

function schemaByName(name: string): JsonSchema | undefined {
	return jsonSchemaOf((schemaModule as Record<string, unknown>)[name]);
}

/** Type a query parameter from how the handler reads it, following a local variable if assigned. */
function inferQuerySchema(body: string, name: string, isArray: boolean): Record<string, unknown> {
	if (isArray) return { type: 'array', items: { type: 'string' } };
	const call = new RegExp(`searchParams\\.get\\(\\s*['"]${name}['"]\\s*\\)`);
	const match = call.exec(body);
	if (!match) return { type: 'string' };

	// The statement the read sits in, and the variable it is assigned to when there is one.
	const lineStart = body.lastIndexOf('\n', match.index) + 1;
	const lineEnd = body.indexOf('\n', match.index);
	const line = body.slice(lineStart, lineEnd === -1 ? undefined : lineEnd);
	const assigned = line.match(/(?:const|let|var)\s+(\w+)\s*=[^;]*searchParams\.get\(/)?.[1];

	const isInteger =
		/\b(parseInt|Number)\s*\(/.test(line) ||
		(assigned !== undefined &&
			new RegExp(`\\b(parseInt|Number)\\s*\\(\\s*${assigned}\\b`).test(body));
	const isBoolean =
		/(===|!==|==)\s*['"](true|false)['"]/.test(line) ||
		(assigned !== undefined &&
			new RegExp(`\\b${assigned}\\s*(===|!==|==)\\s*['"](true|false)['"]`).test(body));

	if (isBoolean) return { type: 'boolean' };
	if (isInteger) return { type: 'integer' };
	return { type: 'string' };
}

/** Parameters from a zod query schema the handler parses, when it uses one. */
function paramsFromQuerySchema(body: string): Param[] | undefined {
	const name = body.match(/\b([A-Za-z0-9_]*QuerySchema)\b/)?.[1];
	if (!name) return undefined;
	const schema = schemaByName(name);
	if (!schema?.properties) return undefined;
	const required: string[] = schema.required ?? [];
	return Object.entries(schema.properties).map(([prop, v]) => {
		const out: Record<string, unknown> = {};
		if (v.type) out.type = v.type;
		if (v.enum) out.enum = v.enum;
		if (v.items?.type) out.items = { type: v.items.type };
		if (v.default !== undefined) out.default = v.default;
		if (v.description) out.description = v.description;
		if (!out.type && !out.enum) out.type = 'string';
		return { name: prop, in: 'query' as const, required: required.includes(prop), schema: out };
	});
}

function collect(): Endpoint[] {
	const endpoints: Endpoint[] = [];
	for (const file of walk(ROUTES)) {
		const text = readFileSync(file, 'utf8');
		const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
		const route = routePath(file);
		const tag = tagFor(route);
		const pathParams: Param[] = [...route.matchAll(/\{([^}]+)\}/g)].map((m) => ({
			name: m[1],
			in: 'path' as const,
			required: true,
			schema: { type: 'string' }
		}));

		const parsed = new Map<string, Endpoint>();
		const aliases: { entry: Endpoint; target: string }[] = [];

		for (const statement of source.statements) {
			if (!ts.isVariableStatement(statement)) continue;
			for (const declaration of statement.declarationList.declarations) {
				if (!ts.isIdentifier(declaration.name)) continue;
				const method = declaration.name.text as (typeof METHODS)[number];
				if (!METHODS.includes(method)) continue;
				const body = text.slice(statement.getStart(), statement.getEnd());
				const { summary, description } = summarise(docComment(statement, text));

				const queryNames = new Set<string>();
				const arrayNames = new Set<string>();
				for (const m of body.matchAll(/searchParams\.(get|getAll)\(\s*['"]([^'"]+)['"]/g)) {
					queryNames.add(m[2]);
					if (m[1] === 'getAll') arrayNames.add(m[2]);
				}
				const query: Param[] = paramsFromQuerySchema(body) ?? [];
				for (const name of queryNames) {
					if (!query.some((q) => q.name === name)) {
						query.push({
							name,
							in: 'query',
							required: false,
							schema: inferQuerySchema(body, name, arrayNames.has(name))
						});
					}
				}

				const parseCall = body.match(/parseBody\(\s*[^,]+,\s*([A-Za-z0-9_]+)\s*\)/);
				const safeParse = body.match(/\b([A-Za-z0-9_]*[Ss]chema)\.(?:safeParse|parse)\(/);
				let bodySchemaName = parseCall?.[1] ?? safeParse?.[1];
				const bodySchema = bodySchemaName ? schemaByName(bodySchemaName) : undefined;
				if (!bodySchema) bodySchemaName = undefined;

				const entry: Endpoint = {
					path: route,
					method,
					tag,
					summary,
					description,
					admin: /requireAdmin\(/.test(body),
					arrCompat: /requireArrCompatEnabled\(/.test(body),
					params: [...pathParams, ...query],
					bodySchemaName,
					bodySchema,
					statuses: statusesIn(body)
				};
				parsed.set(method, entry);
				if (ts.isIdentifier(declaration.initializer ?? ({} as ts.Node))) {
					aliases.push({ entry, target: (declaration.initializer as ts.Identifier).text });
				}
			}
		}

		for (const { entry, target } of aliases) {
			const sourceEntry = parsed.get(target);
			if (!sourceEntry) continue;
			entry.summary ||= sourceEntry.summary;
			entry.description ||= sourceEntry.description;
			entry.admin ||= sourceEntry.admin;
			entry.arrCompat ||= sourceEntry.arrCompat;
			entry.bodySchema ||= sourceEntry.bodySchema;
			entry.bodySchemaName ||= sourceEntry.bodySchemaName;
			if (entry.statuses.length <= 1) entry.statuses = sourceEntry.statuses;
			const merged = new Map<string, Param>();
			for (const p of [...pathParams, ...entry.params, ...sourceEntry.params])
				merged.set(p.name, p);
			entry.params = [...merged.values()];
		}
		for (const entry of parsed.values()) endpoints.push(entry);
	}
	return endpoints.sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
}

/** Inline $defs so viewers never see dangling references. */
function resolveRefs(schema: unknown, root: unknown): unknown {
	if (!schema || typeof schema !== 'object') return schema;
	if (Array.isArray(schema)) return schema.map((s) => resolveRefs(s, root));
	const obj = schema as JsonSchema;
	if (typeof obj.$ref === 'string') {
		const name = obj.$ref.split('/').pop()!;
		const rootObj = (root && typeof root === 'object' ? root : {}) as JsonSchema;
		const target = rootObj.$defs?.[name] ?? rootObj.definitions?.[name];
		return target ? resolveRefs(target, root) : { type: 'object' };
	}
	const out: JsonSchema = {};
	for (const [k, v] of Object.entries(obj)) {
		if (k === '$defs' || k === 'definitions') continue;
		out[k] = resolveRefs(v, root);
	}
	return out;
}

const endpoints = collect();
const overlay: Record<string, Record<string, unknown>> = existsSync(OVERLAY)
	? JSON.parse(readFileSync(OVERLAY, 'utf8'))
	: {};

const paths: Record<string, Record<string, Record<string, unknown>>> = {};
const byTag = new Map<string, number>();
for (const e of endpoints) {
	byTag.set(e.tag, (byTag.get(e.tag) ?? 0) + 1);
	const body = resolveRefs(e.bodySchema, e.bodySchema);
	const responses: Record<string, Record<string, unknown>> = {};
	for (const s of e.statuses)
		responses[String(s.code)] = { description: s.description || 'Response' };
	const extra = overlay[`${e.method} ${e.path}`] ?? {};
	for (const [code, schema] of Object.entries(extra)) {
		responses[code] = {
			description: responses[code]?.description ?? STATUS_TEXT[Number(code)] ?? 'Response',
			content: { 'application/json': { schema } }
		};
	}
	const op: Record<string, unknown> = {
		tags: [e.tag],
		summary: e.summary || `${e.method} ${e.path}`,
		description: e.description || undefined,
		operationId: `${e.method.toLowerCase()}_${e.path.replace(/[^a-z0-9]+/gi, '_')}`,
		parameters: e.params.map((p) => ({
			name: p.name,
			in: p.in,
			required: p.required,
			schema: p.schema
		})),
		responses,
		security: [{ apiKey: [] }, { session: [] }],
		'x-cinephage-admin': e.admin,
		'x-cinephage-arr-compat': e.arrCompat
	};
	const bodyObj = body && typeof body === 'object' ? (body as JsonSchema) : undefined;
	if (bodyObj?.properties) {
		op.requestBody = { required: true, content: { 'application/json': { schema: body } } };
	}
	paths[e.path] ??= {};
	paths[e.path][e.method.toLowerCase()] = op;
}

const spec = {
	openapi: '3.1.0',
	info: {
		title: 'Cinephage API',
		version: process.env.CINEPHAGE_VERSION || 'dev',
		description:
			'Generated from the route handlers in src/routes/api. Auth is a signed-in session cookie or a user API key in the x-api-key header.'
	},
	servers: [{ url: 'http://localhost:3000' }],
	tags: [...byTag.keys()].sort().map((t) => ({ name: t })),
	paths,
	components: {
		securitySchemes: {
			apiKey: { type: 'apiKey', in: 'header', name: 'x-api-key' },
			session: { type: 'apiKey', in: 'cookie', name: 'cinephage.session_token' }
		}
	}
};

const out = cli('--out');
if (out) {
	mkdirSync(dirname(out), { recursive: true });
	writeFileSync(out, JSON.stringify(spec, null, 2) + '\n');
}

const summaries = endpoints.filter((e) => e.summary).length;
const withBody = endpoints.filter((e) => e.bodySchema).length;
const typedQuery = endpoints.reduce(
	(n, e) => n + e.params.filter((p) => p.in === 'query' && p.schema.type !== 'string').length,
	0
);

console.log(
	JSON.stringify(
		{
			files: walk(ROUTES).length,
			endpoints: endpoints.length,
			groups: byTag.size,
			summaries,
			withBodySchema: withBody,
			typedQueryParams: typedQuery,
			responseSchemas: Object.keys(overlay).length,
			out: out ?? null
		},
		null,
		2
	)
);

if (existsSync(COVERAGE)) {
	const baseline = JSON.parse(readFileSync(COVERAGE, 'utf8'));
	const undocumented = endpoints.length - summaries;
	const baselineUndocumented = baseline.endpoints - baseline.summaries;
	if (summaries < baseline.summaries || undocumented > baselineUndocumented) {
		console.error(
			`ERROR: endpoint coverage regressed: ${summaries} summaries for ${endpoints.length} endpoints, ` +
				`${undocumented} undocumented (baseline ${baseline.summaries} summaries for ${baseline.endpoints} ` +
				`endpoints, ${baselineUndocumented} undocumented). Add a JSDoc summary to the new handler(s), ` +
				`or update ${COVERAGE} deliberately.`
		);
		process.exit(1);
	}
}
