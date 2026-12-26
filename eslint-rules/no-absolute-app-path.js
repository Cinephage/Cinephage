/**
 * Local ESLint rule: no-absolute-app-path
 *
 * Cinephage can be built to run under a URL prefix (BASE_PATH, see
 * src/lib/paths.ts). A root-relative literal such as `fetch('/api/x')` or
 * `href="/settings"` ignores that prefix and breaks only for people who serve
 * the app under a subpath, so it is easy to reintroduce without noticing.
 *
 * This rule reports a string or template literal starting with a single `/`
 * when it is used as:
 *   - the URL of fetch(), goto(), invalidate(), preloadData(), preloadCode(),
 *     pushState(), replaceState(), new EventSource(), new WebSocket(),
 *     window.open(), location.assign() / location.replace(), and the project
 *     helpers createSSE(), createDynamicSSE() and searchProgress.startSearch()
 *   - the location of redirect(status, location) and better-auth's
 *     ctx.redirect(location)
 *   - a value assigned to location / location.href / window.location(.href)
 *   - an href / src / action / formaction / srcset / poster attribute in
 *     Svelte markup (plain text or a `{...}` expression)
 *
 * Wrap the path in withBase() from #lib/paths instead. Protocol-relative
 * `//host` URLs, absolute URLs and relative paths are not reported.
 *
 * It also reports resolve() / resolvePath() called on a URL's `.pathname`
 * (e.g. `resolvePath(url.pathname + url.search)` with `url` built from
 * page.url): that pathname already carries the base, so resolving it adds the
 * base a second time. Strip it first with stripBase(), or skip resolve().
 */

const URL_FIRST_ARG_CALLS = new Set([
	'fetch',
	'goto',
	'invalidate',
	'preloadData',
	'preloadCode',
	'pushState',
	'replaceState',
	// Project helpers that hand their URL straight to fetch / EventSource.
	'createSSE',
	'createDynamicSSE',
	'startSearch'
]);
const URL_FIRST_ARG_CONSTRUCTORS = new Set(['EventSource', 'WebSocket']);
const URL_ATTRIBUTES = new Set(['href', 'src', 'action', 'formaction', 'srcset', 'poster']);

const MESSAGE =
	'Root-relative app path "{{path}}" ignores BASE_PATH. Wrap it in withBase() from #lib/paths.js.';
const DOUBLE_BASE_MESSAGE =
	'{{callee}}() on a URL pathname adds BASE_PATH a second time. Pass stripBase(…pathname) instead.';

const RESOLVE_CALLS = new Set(['resolve', 'resolvePath']);

/**
 * True when the start of a resolve() argument is a `.pathname` read: the
 * expression itself, the left end of a `+` concatenation, or the first
 * interpolation of a template literal with no leading text.
 *
 * @param {any} node
 * @returns {boolean}
 */
function startsWithPathname(node) {
	if (!node) return false;
	if (node.type === 'BinaryExpression' && node.operator === '+')
		return startsWithPathname(node.left);
	if (node.type === 'TemplateLiteral') {
		return (node.quasis[0]?.value.cooked ?? '') === '' && startsWithPathname(node.expressions[0]);
	}
	return (
		node.type === 'MemberExpression' &&
		!node.computed &&
		node.property.type === 'Identifier' &&
		node.property.name === 'pathname'
	);
}

/**
 * Root-relative literals that can end up as the value of `node`: the literal
 * itself, either branch of a ternary, either side of `??` / `||`, or the left
 * end of a `+` concatenation.
 *
 * @param {any} node ESTree expression (or null)
 * @returns {{ node: any, text: string }[]}
 */
function candidateLiterals(node) {
	if (!node) return [];
	switch (node.type) {
		case 'Literal':
			return typeof node.value === 'string' ? [{ node, text: node.value }] : [];
		case 'TemplateLiteral':
			return [{ node, text: node.quasis[0]?.value.cooked ?? '' }];
		case 'ConditionalExpression':
			return [...candidateLiterals(node.consequent), ...candidateLiterals(node.alternate)];
		case 'LogicalExpression':
			return node.operator === '&&'
				? candidateLiterals(node.right)
				: [...candidateLiterals(node.left), ...candidateLiterals(node.right)];
		case 'BinaryExpression':
			return node.operator === '+' ? candidateLiterals(node.left) : [];
		case 'ArrowFunctionExpression':
			// createSSE(() => `/api/...`) style URL factories
			return node.body.type === 'BlockStatement' ? [] : candidateLiterals(node.body);
		default:
			return [];
	}
}

/** @param {unknown} text */
function isAppAbsolute(text) {
	return typeof text === 'string' && text.startsWith('/') && !text.startsWith('//');
}

// Receivers whose `.fetch` is the platform fetch (SvelteKit's event.fetch in
// load functions and handlers, or the global). Any other `x.fetch(...)` is a
// client for some other service (TMDB, an indexer) whose paths are not ours.
const PLATFORM_FETCH_RECEIVERS = new Set(['event', 'window', 'globalThis', 'self']);

/**
 * Name of a callee this rule cares about, or null. Bare calls are matched by
 * name (`fetch`, `goto`, `createSSE`); member calls only where the receiver is
 * known: `event.fetch`, `window.open`, `location.assign`, `ctx.redirect`,
 * `searchProgress.startSearch`.
 *
 * @param {any} callee
 * @returns {string | null}
 */
function calleeName(callee) {
	if (callee.type === 'Identifier') return callee.name;
	if (
		callee.type !== 'MemberExpression' ||
		callee.computed ||
		callee.property.type !== 'Identifier'
	) {
		return null;
	}
	const prop = callee.property.name;
	const object = callee.object;
	const objectName =
		object.type === 'Identifier'
			? object.name
			: object.type === 'MemberExpression' &&
				  !object.computed &&
				  object.property.type === 'Identifier'
				? object.property.name
				: null;
	if (prop === 'fetch' && PLATFORM_FETCH_RECEIVERS.has(objectName)) return 'fetch';
	if (prop === 'open' && objectName === 'window') return 'window.open';
	if ((prop === 'assign' || prop === 'replace') && objectName === 'location')
		return 'location.assign';
	if (prop === 'startSearch' && objectName === 'searchProgress') return 'startSearch';
	// better-auth endpoint context: ctx.redirect(location)
	if (prop === 'redirect' && objectName === 'ctx') return 'ctx.redirect';
	return null;
}

/**
 * True for `location`, `x.location`, `location.href`, `x.location.href`.
 *
 * @param {any} node
 * @returns {boolean}
 */
function isLocationTarget(node) {
	if (node.type === 'Identifier') return node.name === 'location';
	if (node.type !== 'MemberExpression' || node.computed || node.property.type !== 'Identifier') {
		return false;
	}
	if (node.property.name === 'location') return true;
	if (node.property.name === 'href') return isLocationTarget(node.object);
	return false;
}

/** @type {import('eslint').Rule.RuleModule} */
export default {
	meta: {
		type: 'problem',
		docs: {
			description: 'Disallow root-relative app paths that ignore the BASE_PATH prefix'
		},
		schema: [],
		messages: { absolute: MESSAGE, doubleBase: DOUBLE_BASE_MESSAGE }
	},
	create(context) {
		/** @param {any} valueNode */
		function check(valueNode) {
			for (const { node, text } of candidateLiterals(valueNode)) {
				if (!isAppAbsolute(text)) continue;
				context.report({ node, messageId: 'absolute', data: { path: text.slice(0, 60) } });
			}
		}

		return {
			CallExpression(node) {
				if (
					node.callee.type === 'Identifier' &&
					RESOLVE_CALLS.has(node.callee.name) &&
					startsWithPathname(node.arguments[0])
				) {
					context.report({
						node: node.arguments[0],
						messageId: 'doubleBase',
						data: { callee: node.callee.name }
					});
				}
				const name = calleeName(node.callee);
				if (!name) return;
				if (
					URL_FIRST_ARG_CALLS.has(name) ||
					name === 'window.open' ||
					name === 'location.assign' ||
					name === 'ctx.redirect'
				) {
					check(node.arguments[0]);
				} else if (name === 'redirect') {
					check(node.arguments[1]);
				}
			},
			NewExpression(node) {
				if (node.callee.type === 'Identifier' && URL_FIRST_ARG_CONSTRUCTORS.has(node.callee.name)) {
					check(node.arguments[0]);
				}
			},
			AssignmentExpression(node) {
				if (isLocationTarget(node.left)) check(node.right);
			},
			/** @param {any} node svelte-eslint-parser attribute node */
			SvelteAttribute(node) {
				if (node.key?.type !== 'SvelteName' || !URL_ATTRIBUTES.has(node.key.name.toLowerCase())) {
					return;
				}
				const first = node.value?.[0];
				if (!first) return;
				if (first.type === 'SvelteLiteral') {
					if (isAppAbsolute(first.value)) {
						context.report({
							node,
							messageId: 'absolute',
							data: { path: first.value.slice(0, 60) }
						});
					}
				} else if (first.type === 'SvelteMustacheTag') {
					check(first.expression);
				}
			}
		};
	}
};
