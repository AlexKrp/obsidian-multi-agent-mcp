/** The credential store's rules that need a moving clock or a damaged file. */

import { describe, expect, it } from 'vitest';

import {
	CredentialStore,
	MAX_SESSIONS_PER_ROLE,
	parseRoleCredentials,
	ROLE_LIFETIME_MS,
	ROLE_SCOPES,
	SESSION_IDLE_MS,
	SESSION_STALE_MS,
	type RoleCredential,
} from '../../src/core/auth/credentials.js';
import { ApiError } from '../../src/errors.js';

const READER = { label: 'reader', role: 'reader', neverExpires: false } as const;

function storeAt(startMs = 1_000) {
	const clock = { now: startMs };
	let saved: readonly RoleCredential[] = [];
	const store = new CredentialStore(
		{
			read: () => saved,
			write: (next) => {
				saved = next;
				return Promise.resolve();
			},
		},
		() => clock.now,
	);
	return { store, clock, saved: () => saved };
}

describe('sessions', () => {
	it('ends an hour after its last use, not after it opened', async () => {
		const { store, clock } = storeAt();
		const { credential } = await store.createRole(READER);
		const { token } = store.open(credential.id, null);

		clock.now += SESSION_IDLE_MS - 1;
		expect(await store.identify(token)).not.toBeNull();
		clock.now += SESSION_IDLE_MS - 1;
		expect(await store.identify(token)).not.toBeNull();
		clock.now += SESSION_IDLE_MS;
		expect(await store.identify(token)).toBeNull();
	});

	it('never outlives its role, and says so in its expiry', async () => {
		const { store, clock } = storeAt();
		const { credential, token: roleToken } = await store.createRole(READER);
		clock.now += ROLE_LIFETIME_MS - 1;
		const { token, session } = store.open(credential.id, null);

		expect(session.expiresAt).toBe(credential.expires_at);
		clock.now += 1;
		expect(await store.identify(token)).toBeNull();
		expect(await store.identify(roleToken)).toBeNull();
	});

	it('caps live sessions per role while all of them are in use', async () => {
		const { store, clock } = storeAt();
		const first = (await store.createRole(READER)).credential.id;
		const second = (await store.createRole(READER)).credential.id;
		for (let opened = 0; opened < MAX_SESSIONS_PER_ROLE; opened += 1) {
			store.open(first, null);
		}

		try {
			store.open(first, null);
			expect.unreachable('the cap did not hold');
		} catch (error: unknown) {
			expect(error).toBeInstanceOf(ApiError);
			expect((error as ApiError).code).toBe('RATE_LIMITED');
			expect((error as ApiError).recovery?.parameters?.['retry_after_ms']).toBe(SESSION_STALE_MS);
		}
		expect(() => store.open(second, null)).not.toThrow();

		clock.now += SESSION_STALE_MS - 1;
		expect(() => store.open(first, null)).toThrow();
		clock.now += 1;
		expect(() => store.open(first, null)).not.toThrow();
	});

	it('ends only the stalest session to make room at the cap', async () => {
		const { store, clock } = storeAt();
		const role = (await store.createRole(READER)).credential.id;
		const opened = Array.from({ length: MAX_SESSIONS_PER_ROLE }, () => store.open(role, null).session.id);
		clock.now += SESSION_STALE_MS - 1;
		for (const id of opened.filter((_id, index) => index !== 3)) {
			store.identifySession(role, id);
		}
		clock.now += 1;

		const added = store.open(role, null).session.id;

		expect(store.sessions().map(({ id }) => id)).toEqual([...opened.filter((id) => id !== opened[3]), added]);
	});

	it('is found by id only together with the role that opened it', async () => {
		const { store, clock } = storeAt();
		const mine = (await store.createRole(READER)).credential.id;
		const other = (await store.createRole(READER)).credential.id;
		const { session } = store.open(mine, 'lead');

		clock.now += 5;
		expect(store.identifySession(mine, session.id)).toMatchObject({ tier: 'session', credentialId: session.id });
		expect(store.sessions()[0]?.lastUsedAt).toBe(clock.now);
		// Anything else is only the role, which holds no vault access.
		for (const [role, id] of [[other, session.id], [mine, 'sess_wrong'], [mine, null]] as const) {
			expect(store.identifySession(role, id)).toMatchObject({ tier: 'scoped', credentialId: role });
		}

		await store.revokeRole(mine);
		expect(store.identifySession(mine, session.id)).toBeNull();
	});

	it('stamps the role as used when a session opens', async () => {
		const { store, clock, saved } = storeAt();
		const { credential } = await store.createRole(READER);
		clock.now += 5;
		store.open(credential.id, null);
		expect(saved()[0]?.last_used_at).toBe(clock.now);
	});
});

describe('roles', () => {
	it('gives a reader no scope that changes the vault, and nobody delete, commands, or templates', () => {
		expect(ROLE_SCOPES.reader.every((scope) => scope.endsWith(':read'))).toBe(true);
		for (const scope of ['vault:delete', 'commands:execute', 'templates:execute'] as const) {
			expect(ROLE_SCOPES.writer).not.toContain(scope);
		}
	});

	it('survives a trip through the data file', async () => {
		const { store, saved } = storeAt();
		await store.createRole({ ...READER, neverExpires: true });
		expect(parseRoleCredentials(JSON.parse(JSON.stringify(saved())))).toEqual(saved());
	});

	it.each([
		['a missing expiry, which must not become "never expires"', { expires_at: undefined }],
		['a hash that is not one', { token_hash: 'abc' }],
		['an unknown role', { role: 'admin' }],
		['an unknown scope', { scopes: ['*'] }],
	])('ignores a saved record with %s', async (_what, damage) => {
		const { store, saved } = storeAt();
		await store.createRole(READER);
		expect(parseRoleCredentials([{ ...saved()[0], ...damage }])).toEqual([]);
	});

	it('reads a data file with no list as no credentials', () => {
		expect(parseRoleCredentials(undefined)).toEqual([]);
	});
});
