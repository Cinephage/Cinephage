/**
 * Generate API documentation from the route handlers themselves.
 *
 * Reads every src/routes/api/**\/+server.ts, pulls the exported HTTP methods, the
 * doc comment above each one, query parameters read from the URL, the zod schema
 * a body is parsed with, the auth helper it calls and the status codes it returns,
 * then writes:
 *
 *   --spec <file>   an OpenAPI 3.1 document (import into Postman, Insomnia, Scalar)
 *   --md <dir>      one Markdown page per route group for the docs site
 *
 * Request bodies come from the real zod schema via z.toJSONSchema(), so a field
 * rename in validation/schemas.ts lands in the docs on the next run.
 *
 *   npx tsx scripts/generate-api-docs.mts --md ../docs/docs/reference/api/generated \
 *     --spec ../docs/static/openapi.json
 */
import ts from 'typescript';
import { readFileSync, writeFileSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { join, relative, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import * as schemaModule from '../src/lib/validation/schemas.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const ROUTES = join(ROOT, 'src/routes/api');

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const;

type Param = { name: string; in: 'path' | 'query'; required: boolean };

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
	statuses: { code: number; description: string }[];
};

const STATUS_TEXT: Record<number, string> = {
	200: 'OK',
	201: 'Created',
	202: 'Accepted',
	204: 'No content',
	304: 'Not modified',
	400: 'Bad request — validation failed',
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
	const rel = relative(ROOT, file).replace(/^src\/routes/, '').replace(/\/\+server\.ts$/, '');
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

function displayName(tag: string): string {
	const words = tag.replace(/[{}/-]+/g, ' ').trim().split(/\s+/);
	return words.map((w, i) => (i === 0 ? w.charAt(0).toUpperCase() + w.slice(1) : w)).join(' ');
}

function docComment(node: ts.Node, text: string): string[] {
	const ranges = ts.getLeadingCommentRanges(text, node.getFullStart()) ?? [];
	const last = ranges.filter((r) => r.kind === ts.SyntaxKind.MultiLineCommentTrivia).pop();
	if (!last) return [];
	return text
		.slice(last.pos + 3, last.end - 2)
		.split('\n')
		.map((line) => line.replace(/^\s*\*?\s?/, '').trimEnd())
		.filter((line, i, all) => line.trim() !== '' || all[i - 1]?.trim() !== '');
}

function summarise(comment: string[]): { summary: string; description: string } {
	const lines = [...comment];
	while (lines.length && !lines[0].trim()) lines.shift();
	// The first line is usually "GET /api/x" — a restatement of the route, not prose.
	if (lines.length && /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+\//.test(lines[0].trim())) lines.shift();
	const cleaned = lines.map((l) => l.trim()).filter(Boolean);
	return { summary: cleaned[0] ?? '', description: cleaned.slice(1).join(' ') };
}

function statusesIn(body: string): { code: number; description: string }[] {
	const codes = new Set<number>();
	for (const m of body.matchAll(/status:\s*(\d{3})/g)) codes.add(Number(m[1]));
	if (!codes.size) codes.add(200);
	return [...codes]
		.sort((a, b) => a - b)
		.map((code) => ({ code, description: STATUS_TEXT[code] ?? '' }));
}

function schemaByName(name: string): unknown {
	const candidate = (schemaModule as Record<string, unknown>)[name];
	if (!candidate || typeof candidate !== 'object' || !('safeParse' in candidate)) return undefined;
	try {
		return z.toJSONSchema(candidate as z.ZodType, { io: 'input', target: 'draft-2020-12', unrepresentable: 'any' });
	} catch {
		return undefined;
	}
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
			required: true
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

				const query: Param[] = [];
				for (const m of body.matchAll(/searchParams\.(get|getAll)\(\s*['"]([^'"]+)['"]/g)) {
					if (!query.some((q) => q.name === m[2])) query.push({ name: m[2], in: 'query', required: false });
				}

				let bodySchemaName: string | undefined;
				const parseCall = body.match(/parseBody\(\s*[^,]+,\s*([A-Za-z0-9_]+)\s*\)/);
				const safeParse = body.match(/\b([A-Za-z0-9_]*[Ss]chema)\.(?:safeParse|parse)\(/);
				bodySchemaName = parseCall?.[1] ?? safeParse?.[1];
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
				// `export const PUT = PATCH;` has no comment of its own.
				if (
					ts.isIdentifier(declaration.initializer ?? ({} as ts.Node)) &&
					(declaration.initializer as ts.Identifier).text
				) {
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
			if (!entry.statuses.length || entry.statuses.length === 1) entry.statuses = sourceEntry.statuses;
			const merged = new Map<string, Param>();
			for (const p of [...pathParams, ...entry.params, ...sourceEntry.params]) merged.set(p.name, p);
			entry.params = [...merged.values()];
		}
		for (const entry of parsed.values()) endpoints.push(entry);
	}
	return endpoints.sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
}

/* ---------- JSON Schema helpers ---------- */

function resolveRefs(schema: any, root: any): any {
	if (!schema || typeof schema !== 'object') return schema;
	if (typeof schema.$ref === 'string') {
		const name = schema.$ref.split('/').pop()!;
		const target = root?.$defs?.[name] ?? root?.definitions?.[name];
		return target ? resolveRefs(target, root) : { type: 'object' };
	}
	if (Array.isArray(schema)) return schema.map((s) => resolveRefs(s, root));
	const out: any = {};
	for (const [k, v] of Object.entries(schema)) {
		if (k === '$defs' || k === 'definitions') continue;
		out[k] = resolveRefs(v, root);
	}
	return out;
}

function typeOf(schema: any): string {
	if (!schema) return 'any';
	if (schema.enum) return schema.enum.map((v: unknown) => JSON.stringify(v)).join(' | ');
	if (schema.anyOf) return schema.anyOf.map(typeOf).join(' | ');
	if (schema.oneOf) return schema.oneOf.map(typeOf).join(' | ');
	if (schema.type === 'array') return `${typeOf(schema.items)}[]`;
	if (schema.type === 'object' && schema.properties) return 'object';
	return schema.type ?? 'any';
}

function sample(schema: any, depth = 0): unknown {
	if (!schema || depth > 4) return {};
	if (schema.default !== undefined) return schema.default;
	if (schema.enum) return schema.enum[0];
	if (schema.anyOf) return sample(schema.anyOf[0], depth + 1);
	if (schema.type === 'array') return [sample(schema.items, depth + 1)];
	if (schema.type === 'object' || schema.properties) {
		const obj: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(schema.properties ?? {})) obj[k] = sample(v, depth + 1);
		return obj;
	}
	if (schema.type === 'integer' || schema.type === 'number') return 0;
	if (schema.type === 'boolean') return false;
	if (schema.type === 'null') return null;
	return 'string';
}

function schemaRows(schema: any): string {
	const props = schema?.properties ?? {};
	const required: string[] = schema?.required ?? [];
	const rows = Object.entries(props).map(([name, raw]) => {
		const v = raw as any;
		const meta: string[] = [];
		if (v.default !== undefined) meta.push(`default \`${JSON.stringify(v.default)}\``);
		if (v.minimum !== undefined) meta.push(`min ${v.minimum}`);
		if (v.maximum !== undefined && v.maximum < 1e9) meta.push(`max ${v.maximum}`);
		if (v.minLength !== undefined) meta.push(`min length ${v.minLength}`);
		if (v.description) meta.push(md(String(v.description)));
		return `| \`${name}\` | ${typeOf(v)} | ${required.includes(name) ? 'yes' : 'no'} | ${meta.join('; ')} |`;
	});
	if (!rows.length) return '';
	return ['| Field | Type | Required | Notes |', '| --- | --- | --- | --- |', ...rows].join('\n');
}

/* ---------- rendering ---------- */

/** github-slugger compatible: the id Docusaurus will give the heading. */
function endpointId(e: Endpoint): string {
	return `${e.method} ${e.path}`
		.toLowerCase()
		.replace(/[^\p{L}\p{N}\s-]/gu, '')
		.trim()
		.replace(/\s+/g, '-');
}

/** Escape characters MDX would read as JSX or an expression. */
function md(text: string): string {
	return text
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/\{/g, '&#123;')
		.replace(/\}/g, '&#125;');
}

function slug(tag: string): string {
	return tag.replace(/[^a-z0-9]+/gi, '-').toLowerCase();
}

function curlFor(e: Endpoint): string {
	const query = e.params.filter((p) => p.in === 'query');
	const path = e.path.replace(/\{([^}]+)\}/g, (_, name) => `<${name}>`) + (query.length ? `?${query[0].name}=<value>` : '');
	const lines = [
		`curl -s "http://localhost:3000${path}" \\`,
		`  -H "x-api-key: $CINEPHAGE_API_KEY"` + (e.bodySchema ? ' \\' : '')
	];
	if (e.bodySchema) lines.push(`  -H "content-type: application/json" \\`, `  -d '${JSON.stringify(sample(e.bodySchema))}'`);
	return '```bash\n' + lines.join('\n') + '\n```';
}

function pageFor(tag: string, list: Endpoint[]): string {
	const title = `${displayName(tag)} endpoints`;
	const intro =
		`Every route under \`/api/${tag.split('/').slice(0, 2).join('/')}\`. Generated from the route handlers, so a ` +
		`parameter or field added in code appears here without a docs change.`;
	const parts: string[] = [
		'---',
		`title: ${JSON.stringify(title)}`,
		`description: ${JSON.stringify(`Generated reference for the ${tag} routes: ${list.length} endpoint(s).`)}`,
		'slug: /reference/api/generated/' + slug(tag),
		'---',
		'',
		`# ${title}`,
		'',
		intro,
		'',
		`${list.length} endpoint${list.length === 1 ? '' : 's'} in this group.`,
		'',
		'| Method | Path | Auth | Purpose |',
		'| --- | --- | --- | --- |',
		...list.map(
			(e) =>
				`| \`${e.method}\` | [\`${e.path}\`](#${endpointId(e)}) | ${
					e.admin ? 'admin' : 'user'
				} | ${md(e.summary) || '—'} |`
		),
		''
	];

	for (const e of list) {
		parts.push(`## ${e.method} ${md(e.path)}`, '');
		if (e.summary) parts.push(md(e.summary));
		if (e.description) parts.push('', md(e.description));
		parts.push('');
		parts.push(
			`**Auth:** ${e.admin ? 'admin session or an admin API key' : 'any signed-in session or API key'}` +
				(e.arrCompat ? ' · requires the Radarr/Sonarr compatibility toggle' : '')
		);
		if (e.params.length) {
			parts.push('', '### Parameters', '', '| Name | In | Required |', '| --- | --- | --- |');
			for (const p of e.params) parts.push(`| \`${p.name}\` | ${p.in} | ${p.required ? 'yes' : 'no'} |`);
		}
		if (e.bodySchema) {
			const rows = schemaRows(e.bodySchema);
			parts.push('', '### Request body', '', `Schema: \`${e.bodySchemaName}\``, '');
			if (rows) parts.push(rows, '');
			else {
				parts.push('One of several shapes; a minimal body looks like this:', '');
				parts.push('```json', JSON.stringify(sample(e.bodySchema), null, 2), '```', '');
			}
		}
		parts.push('', '### Responses', '', '| Status | Meaning |', '| --- | --- |');
		for (const s of e.statuses) parts.push(`| \`${s.code}\` | ${md(s.description) || '—'} |`);
		parts.push('', '### Example', '', curlFor(e), '');
	}
	return parts.join('\n') + '\n';
}

function indexPage(tags: Map<string, Endpoint[]>): string {
	const rows = [...tags.entries()]
		.sort((a, b) => a[0].localeCompare(b[0]))
		.map(([tag, list]) => `| [${tag}](/reference/api/generated/${slug(tag)}) | ${list.length} |`);
	return [
		'---',
		'title: Generated endpoint reference',
		'description: Every HTTP route, generated from the route handlers on each build.',
		'---',
		'',
		'# Generated endpoint reference',
		'',
		'These pages are generated from `src/routes/api/**/+server.ts`. Method, path, query parameters,',
		'request body schema, auth requirement and returned status codes are read from code; nothing here',
		'is hand-maintained. A route added in the app appears here on the next generation run.',
		'',
		'The same data is published as [OpenAPI 3.1](/openapi.json) for Postman, Insomnia or a client generator.',
		'',
		'| Route group | Endpoints |',
		'| --- | --- |',
		...rows,
		''
	].join('\n');
}

/* ---------- main ---------- */

const mdDir = cli('--md');
const specFile = cli('--spec');
const endpoints = collect();

const byTag = new Map<string, Endpoint[]>();
for (const e of endpoints) {
	const list = byTag.get(e.tag) ?? [];
	list.push(e);
	byTag.set(e.tag, list);
}

if (specFile) {
	const paths: Record<string, any> = {};
	for (const e of endpoints) {
		const body = resolveRefs(e.bodySchema, e.bodySchema);
		const op: any = {
			tags: [e.tag],
			summary: e.summary || `${e.method} ${e.path}`,
			description: e.description || undefined,
			operationId: `${e.method.toLowerCase()}_${e.path.replace(/[^a-z0-9]+/gi, '_')}`,
			parameters: e.params.map((p) => ({
				name: p.name,
				in: p.in,
				required: p.required,
				schema: { type: 'string' }
			})),
			responses: Object.fromEntries(
				e.statuses.map((s) => [String(s.code), { description: s.description || 'Response' }])
			),
			security: [{ apiKey: [] }, { session: [] }],
			'x-cinephage-admin': e.admin,
			'x-cinephage-arr-compat': e.arrCompat
		};
		if (body && (body as any).properties) {
			op.requestBody = {
				required: true,
				content: { 'application/json': { schema: body } }
			};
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
	mkdirSync(dirname(specFile), { recursive: true });
	writeFileSync(specFile, JSON.stringify(spec, null, 2) + '\n');
}

if (mdDir) {
	mkdirSync(mdDir, { recursive: true });
	writeFileSync(join(mdDir, 'index.md'), indexPage(byTag));
	for (const [tag, list] of byTag) writeFileSync(join(mdDir, `${slug(tag)}.md`), pageFor(tag, list));
}

const withBody = endpoints.filter((e) => e.bodySchema).length;
const withSummary = endpoints.filter((e) => e.summary).length;
console.log(
	JSON.stringify(
		{
			files: walk(ROUTES).length,
			endpoints: endpoints.length,
			groups: byTag.size,
			withSummary,
			withBodySchema: withBody,
			mdDir: mdDir ?? null,
			spec: specFile ?? null
		},
		null,
		2
	)
);
