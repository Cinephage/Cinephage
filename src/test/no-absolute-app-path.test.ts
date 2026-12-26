import { RuleTester } from 'eslint';
import sveltePlugin from 'eslint-plugin-svelte';
import { describe, expect, it } from 'vitest';
import rule from '../../eslint-rules/no-absolute-app-path.js';

// RuleTester drives its own describe/it; route them through vitest. Each case
// asserts by throwing, so count the completed run as the test's assertion
// (vitest is configured with requireAssertions).
type Case = () => void;
RuleTester.describe = describe;
RuleTester.it = (text: string, method: Case) =>
	it(text, () => {
		expect(method).not.toThrow();
	});
RuleTester.itOnly = (text: string, method: Case) =>
	it.only(text, () => {
		expect(method).not.toThrow();
	});

const js = new RuleTester({ languageOptions: { ecmaVersion: 2024, sourceType: 'module' } });
// The Svelte parser as eslint-plugin-svelte configures it (it is not a direct dependency).
const svelteLanguageOptions = sveltePlugin.configs.base.find(
	(config) => config.languageOptions?.parser
)?.languageOptions;
const svelte = new RuleTester({ languageOptions: svelteLanguageOptions });

const absolute = [{ messageId: 'absolute' }];
const doubleBase = [{ messageId: 'doubleBase' }];

describe('local/no-absolute-app-path', () => {
	js.run('script code', rule, {
		valid: [
			"fetch(withBase('/api/health'))",
			"fetch('https://api.example.com/x')",
			"fetch('//cdn.example.com/x.js')",
			"fetch('relative/path')",
			'fetch(url)',
			// Clients of other services are not app paths.
			"tmdb.fetch('/movie/603')",
			"this.fetch('/discover/movie')",
			"tmdbCache.invalidate('/discover/')",
			"goto(resolvePath('/library/movies'))",
			"redirect(302, withBase('/login'))",
			"location.href = withBase('/login')",
			'createSSE(() => withBase(`/api/x/${id}/stream`))',
			'goto(resolvePath(stripBase(url.pathname) + url.search))',
			'goto(url.pathname + url.search)',
			"resolvePath('/library/movies')"
		],
		invalid: [
			{ code: "fetch('/api/health')", errors: absolute },
			{ code: 'fetch(`/api/movies/${id}`)', errors: absolute },
			{ code: "event.fetch('/api/x')", errors: absolute },
			{ code: "goto('/library/movies')", errors: absolute },
			{ code: "invalidate('/api/x')", errors: absolute },
			{ code: "redirect(302, '/login')", errors: absolute },
			{ code: "ctx.redirect('/profile?oidc=linked')", errors: absolute },
			{ code: "new EventSource('/api/stream')", errors: absolute },
			{ code: "window.open('/api/export')", errors: absolute },
			{ code: "location.href = '/login'", errors: absolute },
			{ code: "window.location = '/login'", errors: absolute },
			{ code: "createSSE('/api/requests/stream')", errors: absolute },
			{ code: 'createDynamicSSE(() => `/api/movies/${id}/stream`)', errors: absolute },
			{ code: 'searchProgress.startSearch(`/api/movies/${id}/auto-search`)', errors: absolute },
			{ code: "fetch(ok ? '/api/a' : '/api/b')", errors: [...absolute, ...absolute] },
			{ code: "fetch(url ?? '/api/fallback')", errors: absolute },
			{ code: "fetch('/api/x?' + params)", errors: absolute },
			{ code: 'goto(resolvePath(url.pathname + url.search))', errors: doubleBase },
			{ code: 'resolve(page.url.pathname)', errors: doubleBase },
			{ code: 'resolvePath(`${url.pathname}?page=2`)', errors: doubleBase }
		]
	});

	svelte.run('svelte markup', rule, {
		valid: [
			'<a href="https://github.com/x">x</a>',
			'<a href="#top">x</a>',
			'<a href={resolvePath(`/library/movie/${id}`)}>x</a>',
			"<img src={withBase('/logo.png')} alt='' />",
			'<img src={item.poster} alt="" />',
			// Not a URL attribute.
			'<div title="/not/a/link"></div>'
		],
		invalid: [
			{ code: '<a href="/settings">x</a>', errors: absolute },
			{ code: '<a href="/library/movie/{id}">x</a>', errors: absolute },
			{ code: '<a href={`/library/movie/${id}`}>x</a>', errors: absolute },
			{ code: "<a href={x ? '/a' : '/b'}>x</a>", errors: [...absolute, ...absolute] },
			{ code: '<img src="/logo.png" alt="" />', errors: absolute },
			{ code: '<form action="/api/upload"></form>', errors: absolute },
			{ code: '<link rel="icon" href="/logo.png" />', errors: absolute }
		]
	});
});
