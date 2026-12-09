import { describe, expect, it, vi } from 'vitest';

// The decision module imports the DB for its lookups; these tests cover
// only the pure helpers, so keep the import side-effect free.
vi.mock('#lib/server/db/index.js', () => ({ db: {} }));

const { readOidcIdentity, resolveOidcRole, syncedOidcRole } = await import('./oidcSignIn.js');

describe('syncedOidcRole', () => {
	const admin = { group: 'admin', role: 'admin' as const };
	const cinner = { group: 'cinner', role: 'user' as const };

	it.each([
		{
			name: 'unchanged role: nothing to store',
			current: 'user',
			mapped: 'user',
			mappings: [admin],
			expected: null
		},
		{ name: 'promotion', current: 'user', mapped: 'admin', mappings: [admin], expected: 'admin' },
		{
			name: 'demotion by an admin mapping',
			current: 'admin',
			mapped: 'user',
			mappings: [admin],
			expected: 'user'
		},
		{
			name: 'no mappings never demote',
			current: 'admin',
			mapped: 'user',
			mappings: [],
			expected: null
		},
		{
			name: 'user rows alone never demote',
			current: 'admin',
			mapped: 'user',
			mappings: [cinner],
			expected: null
		},
		{
			name: 'unknown current role is set',
			current: undefined,
			mapped: 'user',
			mappings: [],
			expected: 'user'
		}
	] as const)('$name', ({ current, mapped, mappings, expected }) => {
		expect(syncedOidcRole(current, mapped, [...mappings])).toBe(expected);
	});
});

describe('resolveOidcRole', () => {
	const admin = { group: 'admin', role: 'admin' as const };
	const cinner = { group: 'cinner', role: 'user' as const };

	it.each([
		{ name: 'no mappings: everyone is a user', groups: [], mappings: [], expected: 'user' },
		{
			name: 'admin group only: non-members are users',
			groups: ['other'],
			mappings: [admin],
			expected: 'user'
		},
		{ name: 'admin group member', groups: ['admin'], mappings: [admin, cinner], expected: 'admin' },
		{
			name: 'admin beats user',
			groups: ['cinner', 'admin'],
			mappings: [admin, cinner],
			expected: 'admin'
		},
		{ name: 'user group member', groups: ['cinner'], mappings: [admin, cinner], expected: 'user' },
		{
			name: 'user rows set and member of neither: refused',
			groups: ['everyone'],
			mappings: [admin, cinner],
			expected: null
		},
		{
			name: 'no groups at all with user rows: refused',
			groups: [],
			mappings: [cinner],
			expected: null
		},
		{
			name: 'group names are case-sensitive',
			groups: ['Admin'],
			mappings: [admin, cinner],
			expected: null
		}
	])('$name', ({ groups, mappings, expected }) => {
		expect(resolveOidcRole(groups, mappings)).toBe(expected);
	});
});

describe('readOidcIdentity', () => {
	it('returns null without a sub', () => {
		expect(readOidcIdentity({ preferred_username: 'alice' }, 'groups')).toBeNull();
		expect(readOidcIdentity({ sub: '  ' }, 'groups')).toBeNull();
	});

	it('reads the standard claims', () => {
		expect(
			readOidcIdentity(
				{
					sub: 'abc',
					preferred_username: 'alice',
					email: 'alice@example.com',
					email_verified: true,
					picture: 'https://idp.example.com/a.jpg',
					groups: ['admin', 7, 'cinner']
				},
				'groups'
			)
		).toEqual({
			sub: 'abc',
			preferredUsername: 'alice',
			email: 'alice@example.com',
			emailVerified: true,
			picture: 'https://idp.example.com/a.jpg',
			groups: ['admin', 'cinner']
		});
	});

	it('reads groups from a custom claim, including a single string', () => {
		expect(readOidcIdentity({ sub: 'x', roles: 'admin' }, 'roles')?.groups).toEqual(['admin']);
		expect(readOidcIdentity({ sub: 'x', groups: ['a'] }, 'roles')?.groups).toEqual([]);
	});

	it('treats a missing or non-true email_verified as unverified', () => {
		expect(readOidcIdentity({ sub: 'x', email_verified: 'true' }, 'groups')?.emailVerified).toBe(
			false
		);
	});

	it('only accepts http(s) picture URLs', () => {
		const picture = (value: unknown) =>
			readOidcIdentity({ sub: 'x', picture: value }, 'groups')?.picture;
		expect(picture('data:image/svg+xml;base64,AAAA')).toBeNull();
		expect(picture('javascript:alert(1)')).toBeNull();
		expect(picture('/relative.jpg')).toBeNull();
		expect(picture('http://idp.lan/a.png')).toBe('http://idp.lan/a.png');
	});
});
