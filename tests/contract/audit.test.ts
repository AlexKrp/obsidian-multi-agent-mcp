/**
 * `GET /v1/audit` — the change journal, and the endpoint that must never be empty.
 *
 * ## The population is not a fixture
 *
 * docs/internal/api-contract.md requires the journal to carry "at minimum authentication failures and
 * denied operations, so it is never an empty endpoint". The tests below never append to a
 * journal directly: they drive a **real rejection through the app** and then read the route. A
 * test that seeded the journal would prove the *query* works and say nothing about whether
 * anything ever writes to it — which is the half that could silently be missing, since a
 * `journalObserverFor` wired up wrongly compiles and returns 200 with an empty list forever.
 *
 * The authenticator used for those cases is the realistic shape of Phase 3: no `Authorization`
 * header is the anonymous caller, and a presented token that identifies nobody is refused. That
 * gives a single app that can both be refused and read, which is the only way to observe the
 * whole loop.
 *
 * ## Pagination is where this repository's worst failure lives
 *
 * A cursor that lies about its position is worse than no cursor: an agent paging through audit
 * history would skip and repeat entries with no signal that it had. So the page tests are about
 * the *sequence* — that following `next_cursor` visits every entry exactly once, that the byte
 * budget cannot lose one, and that a page which happened to fill exactly does not claim to be
 * truncated.
 */

import { describe, expect, it } from 'vitest';

import { ApiError } from '../../src/types.js';
import { MAX_BYTES_PER_RESPONSE } from '../../src/core/limits.js';
import { ChangeJournal } from '../../src/core/journal.js';
import { ANONYMOUS_CREDENTIAL_ID } from '../../src/core/ratelimit.js';
import {
	ANONYMOUS_CALLER,
	type CallerIdentity,
} from '../../src/adapters/http/middleware.js';
import { SCOPES } from '../../src/core/auth/scopes.js';
import { appWithMockVault, readFailure, readSuccess, readSuccessWithSize } from './fixtures.js';

interface AuditBody {
	readonly entries: readonly {
		readonly sequence: number;
		readonly at: number;
		readonly operation: string;
		readonly actor: {
			readonly actor_id: string;
			readonly tier: 'scoped' | 'session' | 'anonymous';
			readonly client_id: string | null;
			readonly session_id: string | null;
		};
		readonly path: string | null;
		readonly result: 'accepted' | 'refused';
		readonly code: string | null;
		readonly detail: Readonly<Record<string, string | number | boolean | null>>;
	}[];
	readonly retained: number;
}

/**
 * An authenticator with the shape Phase 3 will have: no header is anonymous, and a presented
 * token that identifies nobody is refused. One app can therefore be refused *and* read, which
 * is what makes the population assertions below possible at all.
 */
function anonymousOrRefused(presented: string | null): Promise<CallerIdentity | null> {
	return Promise.resolve(presented === null ? ANONYMOUS_CALLER : null);
}

/** An app whose auth refuses every presented token, so `AUTH_REQUIRED` is reachable. */
function refusingApp() {
	return appWithMockVault({}, { auth: { identify: anonymousOrRefused } });
}

/** The same, over a vault with notes in it, so "reads nothing" is a claim about the route. */
function refusingAppWithVault() {
	return appWithMockVault(
		{
			files: [
				{ path: 'Projects/Roadmap.md', content: '# Goals' },
				{ path: 'Projects/Research.md', content: '# Notes' },
			],
		},
		{ auth: { identify: anonymousOrRefused } },
	);
}

/**
 * Force `count` refusals, each a distinct request so each carries its own journal entry.
 *
 * Asserts only that every call was refused. It deliberately does **not** assert
 * `journal.length === count`: a test that refuses, reads, and refuses again has more entries than
 * the second call requested, and an equality here would be a fixture bug reported as a product
 * bug. Tests that care about the count assert it themselves, where the intent is visible.
 */
async function refuse(count: number, journal: ChangeJournal, app: ReturnType<typeof refusingApp>['app']) {
	for (let index = 0; index < count; index += 1) {
		const response = await app.request('/v1/audit', {
			headers: { authorization: `Bearer aic_wrong_${String(index)}` },
		});
		expect(response.status).toBe(401);
	}
	expect(journal.length).toBeGreaterThanOrEqual(count);
}

describe('GET /v1/audit', () => {
	it('is empty only before anything has been refused', async () => {
		// Phase 1 has no write surface, so the honest empty answer is "nothing has happened
		// yet" — and it is empty *only* for that reason, which the next two cases prove.
		const { app, mock } = appWithMockVault();

		const body = await readSuccess<AuditBody>(await app.request('/v1/audit'));

		expect(body.data.entries).toEqual([]);
		expect(body.meta.truncated).toBe(false);
		expect(body.meta.omitted).toEqual([]);
		expect(body.data.retained).toBe(0);
		expect(mock.reads.total).toBe(0);
	});

	/**
	 * A refusal raised *inside a handler*, journalled — the case this file never covered.
	 *
	 * Every other population case here is a **chain** refusal (401, from step 2), and those were
	 * journalled correctly. A handler's throw is a different path: Hono's `compose()` wraps every
	 * handler in its own `try`/`catch` and routes the failure to `app.onError`, so the route's
	 * middleware sees `await next()` **resolve normally** and never learns anything happened.
	 *
	 * The consequence was that no route could ever produce a journal entry, and `/v1/audit` was
	 * permanently empty while `docs/internal/api-contract.md` promised it never would be. Nothing detected
	 * it, because a 404 with an empty journal looks exactly like an endpoint nothing has called.
	 *
	 * So this drives the real request — a path the vault does not hold — and asserts the entry
	 * appears. If the reporting path in `errorHandlerFor` is removed, this fails; nothing else in
	 * the suite does.
	 */
	it('records a refusal raised inside a handler, not only one from the check chain', async () => {
		const { app } = appWithMockVault({ files: [{ path: 'Alpha.md', content: '# Alpha' }] });

		// A real handler refusing: the vault does not hold this note.
		const refused = await app.request('/v1/note?path=Missing.md');
		await readFailure(refused, 404, 'NOTE_NOT_FOUND');

		const body = await readSuccess<AuditBody>(await app.request('/v1/audit'));

		expect(body.data.entries).toHaveLength(1);
		const [entry] = body.data.entries;
		expect(entry?.operation).toBe('request_rejected');
		expect(entry?.result).toBe('refused');
		// The code the client received is the code the journal recorded, so the two cannot drift.
		expect(entry?.code).toBe('NOTE_NOT_FOUND');
		expect(entry?.path).toBe('Missing.md');
		// Per-route attribution survives the hop through `onError`: this is the note route's
		// operation id, not a generic one.
		expect(entry?.detail['operation_id']).toBe('read_note');
	});

	it('records a real rejection the app produced, and serves it back', async () => {
		// The population case. Nothing here writes to the journal by hand: the request is
		// refused by the check chain, and `middlewareFor`'s observer records it.
		const { app, journal } = refusingApp();

		const refused = await app.request('/v1/audit', { headers: { authorization: 'Bearer aic_nope' } });
		await readFailure(refused, 401, 'AUTH_REQUIRED');

		const body = await readSuccess<AuditBody>(await app.request('/v1/audit'));

		expect(body.data.entries).toHaveLength(1);
		const [entry] = body.data.entries;
		expect(entry?.operation).toBe('request_rejected');
		expect(entry?.result).toBe('refused');
		expect(entry?.code).toBe('AUTH_REQUIRED');
		expect(entry?.sequence).toBe(1);
		expect(entry?.actor.actor_id).toBe(ANONYMOUS_CREDENTIAL_ID);
		expect(entry?.actor.tier).toBe('anonymous');
		expect(journal.length).toBe(1);
	});

	it('records which endpoint refused, in the entry detail', async () => {
		// Core's `operation` is a closed vocabulary shared by every refusal, so the endpoint has
		// to be recorded too — an entry that cannot say what was refused is not auditable.
		const { app } = refusingApp();

		await app.request('/v1/audit?path=Projects%2FRoadmap.md', {
			headers: { authorization: 'Bearer aic_nope', 'x-client-id': 'claude-code' },
		});

		const body = await readSuccess<AuditBody>(await app.request('/v1/audit'));
		const entry = body.data.entries[0];

		expect(entry?.detail['operation_id']).toBe('query_audit');
		expect(entry?.detail['method']).toBe('GET');
		expect(entry?.detail['request_path']).toBe('/v1/audit');
		expect(entry?.detail['transport']).toBe('rest');
		expect(typeof entry?.detail['request_id']).toBe('string');
		// The raw `path` is read from the query string, because a refusal short-circuits before
		// the route's validator runs.
		expect(entry?.path).toBe('Projects/Roadmap.md');
		expect(entry?.actor.client_id).toBe('claude-code');
		expect(entry?.actor.session_id).toBeNull();
	});

	it('records no credential value anywhere in an authentication failure', async () => {
		// docs/internal/credentials.md: "Authentication failures are journalled as counts only." There is
		// no parameter through which a token could reach `journalObserverFor`, and this asserts
		// the consequence on the wire rather than the argument shape.
		const { app } = refusingApp();

		await app.request('/v1/audit', { headers: { authorization: 'Bearer aic_super_secret_value' } });

		const body = await readSuccess<AuditBody>(await app.request('/v1/audit'));
		const serialised = JSON.stringify(body);

		expect(serialised).not.toContain('aic_super_secret_value');
		expect(serialised).not.toContain('Authorization');
	});

	it('records a transport refusal with the anonymous actor, because none was established', async () => {
		// The transport check runs before authentication, so there is no identity to read. Core's
		// `actorId` is non-nullable by design, so the anonymous sentinel is recorded with the
		// `anonymous` tier rather than a placeholder nobody could distinguish from a real one.
		const { app, journal } = appWithMockVault({}, { transport: { enabled: () => false } });

		await readFailure(await app.request('/v1/capabilities'), 503, 'TRANSPORT_DISABLED');

		// The audit route is itself unreachable on this app, so the journal is read directly —
		// which is the only way to observe an entry a listener could not have served.
		const entry = journal.at(1);
		expect(entry?.code).toBe('TRANSPORT_DISABLED');
		expect(entry?.actor.actorId).toBe(ANONYMOUS_CREDENTIAL_ID);
		expect(entry?.actor.tier).toBe('anonymous');
		expect(entry?.detail['operation_id']).toBe('read_capabilities');
		expect(entry?.detail['request_path']).toBe('/v1/capabilities');
	});

	it('declares the truncation metadata on every response, because the page is budgetable', async () => {
		// The other half of the pair `GET /v1/capabilities` and `GET /v1/health` assert by
		// absence. `successContent()` makes these four mandatory at the type level, so this
		// suite's job is to prove the values are honest, not that the fields exist.
		const { app } = appWithMockVault();

		const { body, bytes } = await readSuccessWithSize<AuditBody>(await app.request('/v1/audit'));

		expect(body.meta.truncated).toBe(false);
		expect(body.meta.omitted).toEqual([]);
		// Not 0. The journal read is uncharged — `docs/internal/api-contract.md` records why, and
		// `returned_bytes` is the size of the response rather than the cost of the work that
		// produced it (`docs/internal/audit-repository.md` R-006). 0 was honest about the charge and a
		// lie about the response, and it is the lie an agent paging on this number would act on.
		expect(body.meta.returned_bytes).toBe(bytes);
		expect(body.meta.budget).toEqual({
			requested_bytes: MAX_BYTES_PER_RESPONSE,
			returned_bytes: bytes,
			requested_items: 50,
			returned_items: 0,
		});
		expect('next_cursor' in body.meta).toBe(false);
	});

	it('reports what the page spent, in both units', async () => {
		// Byte counts are the honest unit — item counts are a proxy — and `meta.budget` is what
		// lets a caller throttle itself instead of discovering the ceiling by hitting it.
		const { app, journal } = refusingApp();
		await refuse(2, journal, app);

		const body = await readSuccess<AuditBody>(await app.request('/v1/audit?max_response_bytes=5000'));

		expect(body.meta.budget?.requested_bytes).toBe(5000);
		expect(body.meta.budget?.requested_items).toBe(50);
		expect(body.meta.budget?.returned_items).toBe(2);
		expect(body.meta.returned_bytes).toBeGreaterThan(0);
		expect(body.meta.budget?.returned_bytes).toBe(body.meta.returned_bytes);
	});

	it('paginates backwards through history without skipping or repeating an entry', async () => {
		// The property the whole cursor design rests on. Collected by following `next_cursor`
		// until it is absent, and compared against the journal itself.
		const { app, journal } = refusingApp();
		await refuse(5, journal, app);

		const seen: number[] = [];
		let cursor: string | undefined;
		for (let page = 0; page < 10; page += 1) {
			const url = cursor === undefined ? '/v1/audit?max_results=2' : `/v1/audit?max_results=2&cursor=${cursor}`;
			const body = await readSuccess<AuditBody>(await app.request(url));
			seen.push(...body.data.entries.map((entry) => entry.sequence));
			cursor = body.meta.next_cursor;
			if (cursor === undefined) {
				break;
			}
		}

		expect(seen).toEqual([5, 4, 3, 2, 1]);
		expect(new Set(seen).size).toBe(seen.length);
		expect(cursor).toBeUndefined();
	});

	it('names the entry a page stopped at, and carries a cursor for the rest', async () => {
		const { app, journal } = refusingApp();
		await refuse(4, journal, app);

		const body = await readSuccess<AuditBody>(await app.request('/v1/audit?max_results=2'));

		expect(body.data.entries.map((entry) => entry.sequence)).toEqual([4, 3]);
		expect(body.meta.truncated).toBe(true);
		expect(body.meta.omitted).toHaveLength(1);
		expect(body.meta.omitted?.[0]?.reason).toBe('max_items');
		expect(typeof body.meta.next_cursor).toBe('string');
	});

	it('does not claim to be truncated when a page happened to fill exactly', async () => {
		// A page that ends on the last entry is complete. Telling an agent otherwise would send
		// it paging for entries that do not exist — and `truncated` is derived from the omission
		// list and the cursor precisely so this cannot be asserted wrongly.
		const { app, journal } = refusingApp();
		await refuse(2, journal, app);

		const body = await readSuccess<AuditBody>(await app.request('/v1/audit?max_results=2'));

		expect(body.data.entries).toHaveLength(2);
		expect(body.meta.truncated).toBe(false);
		expect(body.meta.omitted).toEqual([]);
		expect('next_cursor' in body.meta).toBe(false);
	});

	it('stops on the byte ceiling, names the reason, and loses no entry between pages', async () => {
		// The bug this guards against is "the page ends where the budget ended, so the cursor
		// points past the entries in between". Collected across pages, every entry appears once.
		const { app, journal } = refusingApp();
		await refuse(6, journal, app);

		const seen: number[] = [];
		let cursor: string | undefined;
		let sawByteOmission = false;
		let largestPage = 0;
		let reported = true;
		for (let page = 0; page < 20; page += 1) {
			const url =
				cursor === undefined ? '/v1/audit?max_response_bytes=400' : `/v1/audit?max_response_bytes=400&cursor=${cursor}`;
			const { body, bytes } = await readSuccessWithSize<AuditBody>(await app.request(url));
			seen.push(...body.data.entries.map((entry) => entry.sequence));
			largestPage = Math.max(largestPage, body.meta.returned_bytes ?? 0);
			// What replaces `largestPage <= 400`. The ceiling still bounds the payload, and
			// `sawByteOmission` below is the proof that it did; what cannot be re-derived from
			// the response is the payload's own size, because the number published is the whole
			// response. So the assertion that survives is the one that was never true by
			// accident: every page reports what it actually weighed.
			reported = reported && body.meta.returned_bytes === bytes;
			sawByteOmission =
				sawByteOmission || (body.meta.omitted ?? []).some((item) => item.reason === 'max_bytes');
			cursor = body.meta.next_cursor;
			if (cursor === undefined) {
				break;
			}
		}

		expect(sawByteOmission).toBe(true);
		expect(reported).toBe(true);
		expect([...seen].sort((left, right) => right - left)).toEqual([6, 5, 4, 3, 2, 1]);
		expect(new Set(seen).size).toBe(seen.length);
		expect(largestPage).toBeGreaterThan(0);
	});

	it('filters by operation, and a filter that matches nothing is empty rather than absent', async () => {
		const { app, journal } = refusingApp();
		await refuse(2, journal, app);

		const refused = await readSuccess<AuditBody>(await app.request('/v1/audit?operation=request_rejected'));
		expect(refused.data.entries).toHaveLength(2);

		// `write_applied` is a real operation that has not happened yet. An empty page is the
		// honest answer; an error, or a page silently ignoring the filter, would not be.
		const applied = await readSuccess<AuditBody>(await app.request('/v1/audit?operation=write_applied'));
		expect(applied.data.entries).toEqual([]);
		expect(applied.meta.truncated).toBe(false);
	});

	it('filters by credential and by path', async () => {
		const { app } = refusingApp();
		// One refusal that named a vault path and one that did not — the second is what makes
		// the filter assertion meaningful, because a `path` filter matching everything would
		// otherwise pass with one entry in the journal.
		await readFailure(
			await app.request('/v1/audit?path=Projects%2FRoadmap.md', {
				headers: { authorization: 'Bearer aic_nope' },
			}),
			401,
			'AUTH_REQUIRED',
		);
		await readFailure(
			await app.request('/v1/audit', { headers: { authorization: 'Bearer aic_nope' } }),
			401,
			'AUTH_REQUIRED',
		);

		const byPath = await readSuccess<AuditBody>(await app.request('/v1/audit?path=Projects%2FRoadmap.md'));
		expect(byPath.data.entries).toHaveLength(1);

		const byCredential = await readSuccess<AuditBody>(
			await app.request(`/v1/audit?credential_id=${ANONYMOUS_CREDENTIAL_ID}`),
		);
		expect(byCredential.data.entries).toHaveLength(2);

		const byOther = await readSuccess<AuditBody>(await app.request('/v1/audit?credential_id=cred_nobody'));
		expect(byOther.data.entries).toEqual([]);
	});

	it('refuses an operation it does not declare, rather than matching nothing', async () => {
		// The operation filter is an enum over core's closed vocabulary, so a typo is a caller
		// error. Silently returning an empty page would look exactly like "no such events".
		const { app } = appWithMockVault();

		const body = await readFailure(
			await app.request('/v1/audit?operation=read_everything'),
			400,
			'INVALID_ARGUMENT',
		);

		expect(body.error.retryable).toBe(false);
		expect(body.error.recovery?.action).toBe('correct_request_parameters');
		expect(body.error.recovery?.parameters).toMatchObject({ fields: ['operation'] });
	});

	it('refuses a malformed query value with the field named', async () => {
		const { app } = appWithMockVault();

		const body = await readFailure(await app.request('/v1/audit?max_results=0'), 400, 'INVALID_ARGUMENT');

		// The field named is the **request knob**, so it moves with the rename. Distinct from
		// `meta.omitted[].reason`, which is the published omission vocabulary and still says
		// `max_items` — the two share a word and are not the same thing.
		expect(body.error.recovery?.parameters).toMatchObject({ fields: ['max_results'] });
		// Not a 500: without the validation hook a rejected query reaches `app.onError` as an
		// unrecognised error and the caller is told to look at the server.
		expect(body.error.code).not.toBe('INTERNAL_ERROR');
	});

	it('refuses a budget above the published ceiling with 413, not 400', async () => {
		// `errors.ts` fixes this at 413 because exceeding a ceiling the contract publishes is a
		// size problem, and the remedy is a different action from "fix your parameter".
		const { app } = appWithMockVault();

		const body = await readFailure(
			await app.request(`/v1/audit?max_response_bytes=${String(MAX_BYTES_PER_RESPONSE + 1)}`),
			413,
			'RESULT_LIMIT_EXCEEDED',
		);

		expect(body.error.retryable).toBe(false);
		expect(body.error.recovery).toMatchObject({
			action: 'reduce_request_budget',
			parameters: { parameter: 'max_response_bytes', ceiling: MAX_BYTES_PER_RESPONSE },
		});
	});

	it('refuses a cursor it did not issue, and says how to start again', async () => {
		// `src/core/cursor.ts` fixes this at INVALID_ARGUMENT: a position is only meaningful
		// relative to the set it was taken from, so a malformed cursor is a bad argument rather
		// than a conflict or an expired plan.
		const { app } = appWithMockVault();

		const body = await readFailure(await app.request('/v1/audit?cursor=not-a-cursor'), 400, 'INVALID_ARGUMENT');

		expect(body.error.recovery?.action).toBe('restart_pagination');
	});

	it('keeps a cursor valid across appends, because the journal only grows', async () => {
		// The reason the audit cursor is bound to no vault revision: an append adds to the end
		// and moves no existing entry, so a position in the journal never stops meaning what it
		// meant. A cursor bound to the vault revision would break here, on every write.
		const { app, journal } = refusingApp();
		await refuse(3, journal, app);

		const first = await readSuccess<AuditBody>(await app.request('/v1/audit?max_results=1'));
		expect(first.data.entries.map((entry) => entry.sequence)).toEqual([3]);
		const cursor = first.meta.next_cursor;
		expect(typeof cursor).toBe('string');

		// Two more refusals land, so the journal now holds five entries and the newest is 5.
		await refuse(2, journal, app);
		expect(journal.length).toBe(5);

		// Following the older cursor still walks exactly the entries that were older than
		// entry 3 when it was minted — 2 then 1 — and not one of the two that arrived since.
		// That is the whole property: an append moved nothing.
		const seen: number[] = [];
		let next: string | undefined = cursor;
		for (let page = 0; page < 10 && next !== undefined; page += 1) {
			const body = await readSuccess<AuditBody>(await app.request(`/v1/audit?max_results=1&cursor=${next}`));
			seen.push(...body.data.entries.map((entry) => entry.sequence));
			next = body.meta.next_cursor;
		}

		expect(seen).toEqual([2, 1]);
		expect(next).toBeUndefined();
	});

	it('refuses a disabled listener with a named remedy', async () => {
		const { app } = appWithMockVault({}, { transport: { enabled: () => false } });

		const body = await readFailure(await app.request('/v1/audit'), 503, 'TRANSPORT_DISABLED');

		expect(body.error.recovery).toMatchObject({ action: 'enable_transport' });
	});

	it('does not charge the file-read budget, because it reads no files', async () => {
		// `docs/internal/concurrency.md` charges file reads, not requests, so a route that read nothing
		// must leave the ledger empty even with a vault full of notes behind it.
		const { app, mock } = refusingAppWithVault();

		await readFailure(
			await app.request('/v1/audit', { headers: { authorization: 'Bearer aic_nope' } }),
			401,
			'AUTH_REQUIRED',
		);
		const body = await readSuccess<AuditBody>(await app.request('/v1/audit'));

		expect(body.data.entries).toHaveLength(1);
		expect(mock.reads.total).toBe(0);
	});

	it('reports an authentication failure the authenticator raised itself', async () => {
		// A broken credential store throws rather than returning null. The refusal still reaches
		// the client as one envelope, and the journal still records it.
		const broken = appWithMockVault(
			{},
			{
				auth: {
					identify: () =>
						Promise.reject(
							new ApiError('INTERNAL_ERROR', 'The credential store is unavailable.', {
								retryable: true,
							}),
						),
				},
			},
		);

		await readFailure(await broken.app.request('/v1/audit'), 500, 'INTERNAL_ERROR');

		const entry = broken.journal.at(1);
		expect(entry?.code).toBe('INTERNAL_ERROR');
		expect(entry?.result).toBe('refused');
	});

	it('stamps each entry from the injected clock, so timestamps are assertable', async () => {
		// The journal takes `nowMs` as a parameter and holds no clock of its own, so a hidden
		// `Date.now()` could not be hiding in it.
		//
		// A constant clock rather than `fixedEnvironment`, whose `newRequestId` advances it: the
		// chain reads the clock once to mint a correlation id and again to start the request, so
		// with an advancing clock the stamped value would be "the base plus one" and the
		// assertion would be about that incidental detail rather than about the stamp.
		const { app, journal } = appWithMockVault(
			{},
			{
				auth: { identify: anonymousOrRefused },
				environment: { now: () => 1234, newRequestId: () => 'req_fixed_clock' },
			},
		);

		await readFailure(
			await app.request('/v1/audit', { headers: { authorization: 'Bearer aic_nope' } }),
			401,
			'AUTH_REQUIRED',
		);

		const body = await readSuccess<AuditBody>(await app.request('/v1/audit'));
		expect(body.data.entries[0]?.at).toBe(1234);
		expect(journal.at(1)?.at).toBe(1234);
	});
});
/** A caller holding every scope except the one these two routes publish. */
const CALLER_WITHOUT_METADATA_READ = {
	auth: {
		identify: (): Promise<CallerIdentity | null> =>
			Promise.resolve({
				credentialId: 'cred_narrow',
				label: 'narrow agent',
				tier: 'session' as const, parentId: 'cred_parent', expiresAt: null, limit: null,
				scopes: SCOPES.filter((scope) => scope !== 'metadata:read'),
			}),
	},
};

describe('published scopes are enforced', () => {
	// A route that publishes `x-scopes` and enforces nothing is a contract that lies:
	// the document tells an agent which credential it needs, and the chain ignores it.
	// `GET /v1/health` and `GET /v1/audit` did exactly that for one commit — invisible
	// while Phase 1 ran unauthenticated, because the anonymous caller holds every scope,
	// and therefore discovered only when credentials arrive, which is the worst moment.
	//
	// These assert the requirement each route is mounted with, which is the only place
	// the two halves could drift apart again.
	it('refuses a caller without the scope health publishes', async () => {
		const { app } = appWithMockVault({}, CALLER_WITHOUT_METADATA_READ);

		const response = await app.request('/v1/health');
		const body = (await response.json()) as { error: { code: string; recovery: { action: string } } };

		expect(response.status).toBe(403);
		expect(body.error.code).toBe('PERMISSION_DENIED');
		expect(body.error.recovery.action).toBe('mint_credential');
	});

	it('refuses a caller without the scope audit publishes', async () => {
		const { app } = appWithMockVault({}, CALLER_WITHOUT_METADATA_READ);

		const response = await app.request('/v1/audit');
		const body = (await response.json()) as { error: { code: string } };

		expect(response.status).toBe(403);
		expect(body.error.code).toBe('PERMISSION_DENIED');
	});

	it('still admits a caller that holds it', async () => {
		const { app } = appWithMockVault();

		expect((await app.request('/v1/health')).status).toBe(200);
	});

	it('leaves capabilities public, since it declares no scope at all', async () => {
		const { app } = appWithMockVault({}, CALLER_WITHOUT_METADATA_READ);

		// The endpoint an agent reaches *before* it has a credential must not be gated
		// behind one, or discovery becomes impossible.
		expect((await app.request('/v1/capabilities')).status).toBe(200);
	});
});
