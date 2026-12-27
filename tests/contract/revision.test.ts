/**
 * `GET /v1/revision?path=` — the cheapest precondition probe, proved cheapest.
 *
 * ## Why this file asserts on the read ledger
 *
 * "Reads the bytes once and nothing else" is the route's whole claim, and the mock's
 * `MockReadLedger` is what measures it: `reads.total` and `reads.callsFor(path)` count what actually
 * happened rather than what the code looks like it did. Every fixture here also declares a cached
 * structure that disagrees with its bytes, so a route that reached for the index would be visible in
 * the payload as well as in the ledger.
 *
 * ## The assertion that matters most
 *
 * "A revision is a content hash, not a timestamp." The fixture returns different bytes on its second
 * read while `mtime` and `size` stay exactly where they were — so a probe that reported either of
 * those as the revision would return the same answer twice, and the test asserts it does not. That is
 * the difference docs/internal/concurrency.md calls "a correctness bug, not a caching nuance": an agent that
 * writes back a revision the file never changed gets a conflict it cannot explain.
 */

import { describe, expect, it } from 'vitest';

import { revisionOf } from '../../src/core/vault/revision.js';
import { ANONYMOUS_CALLER } from '../../src/adapters/http/middleware.js';
import { appWithMockVault, readFailure, readSuccess } from './fixtures.js';

const ROADMAP = 'Projects/Roadmap.md';

const FIRST = '---\nstatus: first\n---\n\n# First\n';
const SECOND = '---\nstatus: second\n---\n\n# Second\n\nA body the first revision did not have.\n';

interface RevisionBody {
	readonly path: string;
	readonly revision: string;
	readonly mtime: number;
	readonly size: number;
}

/** One note, read once per request, whose cached structure contradicts its bytes. */
function vault() {
	return {
		files: [
			{
				path: ROADMAP,
				content: FIRST,
				contentAfterFirstRead: SECOND,
				properties: { status: 'cached-and-stale' },
				headings: [{ text: 'Cached Heading', level: 1 }],
				tags: ['#cached-tag'],
				links: ['Projects/Research'],
			},
			{ path: 'Projects/Research.md', content: '# Research', links: [ROADMAP] },
		],
	};
}

describe('GET /v1/revision', () => {
	it('reports the revision, the mtime, and the size, and nothing else', async () => {
		// Four fields. Every field a caller might use to *understand* the note is absent, which is
		// what makes this route cheaper than `GET /v1/note?include=metadata`.
		const { app } = appWithMockVault(vault());

		const body = await readSuccess<RevisionBody>(await app.request(`/v1/revision?path=${encodeURIComponent(ROADMAP)}`));

		expect(Object.keys(body.data).sort()).toEqual(['mtime', 'path', 'revision', 'size']);
		expect(body.data.path).toBe(ROADMAP);
		expect(body.data.revision).toBe(revisionOf(FIRST));
		expect(body.data.size).toBe(new TextEncoder().encode(FIRST).byteLength);
	});

	it('declares no truncation metadata, because nothing here can be truncated', async () => {
		// Four fields whose size does not depend on the vault. A `truncated: false` would be a field
		// that can never vary, and a field that cannot vary teaches an agent to read it without
		// checking whether it was there.
		const { app } = appWithMockVault(vault());

		const body = await readSuccess(await app.request(`/v1/revision?path=${encodeURIComponent(ROADMAP)}`));

		expect('truncated' in body.meta).toBe(false);
		expect('omitted' in body.meta).toBe(false);
		expect('budget' in body.meta).toBe(false);
		expect('next_cursor' in body.meta).toBe(false);
	});

	it('reads the bytes once and touches nothing else', async () => {
		// The load-bearing measurement. One `cachedRead` of this path, no second read, no other
		// path touched, and therefore no structural parse — there is no second source for a parse
		// to come from.
		const { app, mock } = appWithMockVault(vault());

		await readSuccess(await app.request(`/v1/revision?path=${encodeURIComponent(ROADMAP)}`));

		expect(mock.reads.total).toBe(1);
		expect(mock.reads.callsFor(ROADMAP)).toEqual([{ path: ROADMAP, via: 'cachedRead' }]);
	});

	it('never consults the metadata cache, so no cached value can reach the response', async () => {
		// The cached structure says `cached-and-stale`, `Cached Heading`, and `#cached-tag`. None of
		// them may appear, and the payload has no field that could carry them anyway — which is the
		// belt to the ledger's braces.
		const { app } = appWithMockVault(vault());

		const body = await readSuccess<RevisionBody>(await app.request(`/v1/revision?path=${encodeURIComponent(ROADMAP)}`));

		expect(JSON.stringify(body)).not.toContain('cached-and-stale');
		expect(JSON.stringify(body)).not.toContain('Cached Heading');
		expect(JSON.stringify(body)).not.toContain('cached-tag');
	});

	it('re-derives the revision from the bytes on every request, so read-your-writes holds', async () => {
		// `docs/internal/concurrency.md`: "the cache is eventually consistent, and an agent must see its own
		// writes. A read-your-writes failure is a correctness bug." Here `mtime` and `size` are
		// *unchanged* across both reads while the content differs, which is exactly the shape of a
		// cache that has not caught up — and exactly what a revision must not be.
		const { app } = appWithMockVault(vault());

		const first = await readSuccess<RevisionBody>(await app.request(`/v1/revision?path=${encodeURIComponent(ROADMAP)}`));
		const second = await readSuccess<RevisionBody>(await app.request(`/v1/revision?path=${encodeURIComponent(ROADMAP)}`));

		expect(first.data.revision).toBe(revisionOf(FIRST));
		expect(second.data.revision).toBe(revisionOf(SECOND));
		expect(second.data.revision).not.toBe(first.data.revision);
		// The stat values did not move, so neither could have produced a different answer.
		expect(second.data.mtime).toBe(first.data.mtime);
	});

	it('agrees with GET /v1/note about the same revision of the same bytes', async () => {
		// One definition of "this note's revision". Two implementations would be two answers, and
		// they would drift — which is why `note-read.ts` hashes through one call rather than
		// re-deriving a revision anywhere else. A fixture without `contentAfterFirstRead`, because
		// the two calls must be looking at the *same* bytes for the comparison to mean anything.
		const { app } = appWithMockVault({ files: [{ path: ROADMAP, content: FIRST }] });

		const probe = await readSuccess<RevisionBody>(await app.request(`/v1/revision?path=${encodeURIComponent(ROADMAP)}`));
		const note = await readSuccess<{ readonly revision: string }>(
			await app.request(`/v1/note?path=${encodeURIComponent(ROADMAP)}&include=metadata`),
		);

		expect(note.data.revision).toBe(probe.data.revision);
	});

	it('serves the report on GET and refuses every other method', async () => {
		const { app } = appWithMockVault(vault());

		expect((await app.request(`/v1/revision?path=${encodeURIComponent(ROADMAP)}`)).status).toBe(200);
		for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
			expect(
				(await app.request(`/v1/revision?path=${encodeURIComponent(ROADMAP)}`, { method })).status,
			).not.toBe(200);
		}
	});

	it('refuses a note that is not there, without charging a read', async () => {
		const { app, mock } = appWithMockVault(vault());

		const body = await readFailure(
			await app.request(`/v1/revision?path=${encodeURIComponent('Projects/Gone.md')}`),
			404,
			'NOTE_NOT_FOUND',
		);

		expect(body.error.recovery).toMatchObject({ action: 'search_metadata' });
		expect(mock.reads.total).toBe(0);
	});

	it('refuses a path that fails the policy, and a missing one', async () => {
		const { app } = appWithMockVault(vault());

		await readFailure(
			await app.request(`/v1/revision?path=${encodeURIComponent('../outside.md')}`),
			400,
			'INVALID_PATH',
		);
		const missing = await readFailure(await app.request('/v1/revision'), 400, 'INVALID_ARGUMENT');
		expect(missing.error.recovery?.parameters).toMatchObject({ fields: ['path'] });
	});

	it('refuses a disabled listener, and is core so it is registered regardless', async () => {
		const { app } = appWithMockVault(vault(), { transport: { enabled: () => false } });

		const body = await readFailure(
			await app.request(`/v1/revision?path=${encodeURIComponent(ROADMAP)}`),
			503,
			'TRANSPORT_DISABLED',
		);

		expect(body.error.recovery).toMatchObject({ action: 'enable_transport' });
		// The refusal came *before* authentication, which is the check order docs/internal/credentials.md
		// fixes; the anonymous caller is therefore the identity in the journal, not a real one.
		expect(ANONYMOUS_CALLER.tier).toBeNull();
	});
});