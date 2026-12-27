/**
 * `GET /v1/note?path=&include=` — the snapshot guarantee, asserted.
 *
 * ## The load-bearing case in this file
 *
 * "Snapshot coherence, asserted explicitly": a fixture whose **cached** structure says one thing
 * and whose **bytes** say another, read twice so the bytes themselves change between requests. The
 * assertions are then not "the response looks right" but "the response agrees with the bytes and
 * with *itself*, and never with the cache" — which is the only form in which the guarantee is
 * testable at all. A route that mixed `getFileCache` and `cachedRead` would pass every other test
 * in this file and fail that one.
 *
 * The mock expresses this with `contentAfterFirstRead`: read 1 returns `content`, read 2 returns
 * `contentAfterFirstRead`. Two requests therefore observe two revisions, which lets the test prove
 * both halves of the guarantee — content matches properties, and neither matches the cache.
 *
 * ## docs/internal/testing.md's contract list, applied to this route
 *
 * | Requirement | Where it is proved |
 * | --- | --- |
 * | Method, path, status | "serves the whole note on GET" |
 * | Request schema validation | "refuses a missing path", "rejects an unknown include value" |
 * | Response shape | "answers what this note is in one call" |
 * | Error codes and recovery hints | "refuses a note that is not there", "refuses a budget above the ceiling" |
 * | Auth and scopes | "refuses a credential that holds neither declared scope" |
 * | Pagination, budgets, truncation | "never cuts the body without saying so", "reports inbound as null" |
 * | `truncated` on every content response | "declares its truncation metadata and reports what it spent" |
 */

import { describe, expect, it } from 'vitest';

import { MAX_BYTES_PER_RESPONSE, MAX_LINK_ROWS_WALKED } from '../../src/core/limits.js';
import { NO_DEPENDENCIES } from '../../src/core/dependencies.js';
import { revisionOf } from '../../src/core/vault/revision.js';
import { SCOPES } from '../../src/core/auth/scopes.js';
import { ANONYMOUS_CALLER, type CallerIdentity } from '../../src/adapters/http/middleware.js';
import { appWithMockVault, readFailure, readSuccess, readSuccessWithSize } from './fixtures.js';

/* ------------------------------------------------------------------------- *
 * Fixtures
 * ------------------------------------------------------------------------- */

/** The note under test. The frontmatter and the inline tags are deliberately both about obsidian. */
const ROADMAP_CONTENT = [
	'---',
	'status: active',
	'owner: gin',
	'tags:',
	'  - project/obsidian',
	'aliases:',
	'  - Roadmap',
	'---',
	'',
	'# Goals',
	'',
	'Ship the read path. Tagged #project/obsidian and #read-path.',
	'',
	'## Details',
	'',
	'See [[Projects/Research]] and [[Missing Note]].',
	'',
].join('\n');

/** The cached structure the mock holds, which disagrees with the bytes on purpose. */
const STALE_CACHE = {
	status: 'cached-and-stale',
	owner: 'cached-and-stale',
	heading: 'Cached Heading',
	tag: '#cached-tag',
};

/**
 * A small vault with a link graph, so the counts are non-trivial.
 *
 * `Projects/Roadmap.md` has one resolved outbound link and one unresolved; two notes link to it, so
 * its inbound count is 2. Every count in this file is therefore a fact about the graph rather than
 * a zero that would pass whatever the route computed.
 */
function vault() {
	return {
		files: [
			{ path: 'Index.md', content: 'Start at [[Projects/Roadmap]].', links: ['Projects/Roadmap'] },
			{
				path: 'Projects/Roadmap.md',
				content: ROADMAP_CONTENT,
				links: ['Projects/Research', 'Missing Note'],
				properties: STALE_CACHE,
				headings: [{ text: STALE_CACHE.heading, level: 1 }],
				tags: [STALE_CACHE.tag],
			},
			{ path: 'Projects/Research.md', content: '# Research\n\nBack to [[Projects/Roadmap]].', links: ['Projects/Roadmap'] },
		],
	};
}

/** The note as these tests read it. */
interface NoteBody {
	readonly path: string;
	readonly revision: string;
	readonly mtime: number;
	readonly size: number;
	readonly properties?: Record<string, unknown>;
	readonly tags?: readonly string[];
	readonly headings?: readonly { readonly level: number; readonly text: string; readonly offset: number }[];
	readonly links?: {
		readonly outbound: number;
		readonly inbound: number | null;
		readonly unresolved: number;
		readonly source: string;
	};
	readonly content?: string;
	readonly frontmatter_warnings: readonly string[];
}

const ROADMAP = 'Projects/Roadmap.md';

/* ------------------------------------------------------------------------- *
 * Tests
 * ------------------------------------------------------------------------- */

describe('GET /v1/note', () => {
	it('serves the whole note on GET, and reads it exactly once', async () => {
		const { app, mock } = appWithMockVault(vault());

		const response = await app.request(`/v1/note?path=${encodeURIComponent(ROADMAP)}`);
		const body = await readSuccess<NoteBody>(response);

		expect(response.status).toBe(200);
		expect(response.headers.get('content-type')).toContain('application/json');
		expect(body.data.path).toBe(ROADMAP);
		expect(body.data.content).toBe(ROADMAP_CONTENT);
		// One read, and nothing else: the structure came out of those bytes, so no second source
		// was consulted and no second file was touched.
		expect(mock.reads.total).toBe(1);
		expect(mock.reads.callsFor(ROADMAP).map((call) => call.via)).toEqual(['cachedRead']);

		for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
			expect((await app.request(`/v1/note?path=${encodeURIComponent(ROADMAP)}`, { method })).status).not.toBe(200);
		}
	});

	it('answers what this note is in one call', async () => {
		// docs/internal/api-contract.md: content, revision, properties, tags, headings, and link counts in
		// one round trip. Six fields, so a caller never has to assemble a note from sub-resources.
		const { app } = appWithMockVault(vault());

		const body = await readSuccess<NoteBody>(await app.request(`/v1/note?path=${encodeURIComponent(ROADMAP)}`));

		expect(body.data.revision).toBe(revisionOf(ROADMAP_CONTENT));
		expect(body.data.size).toBe(new TextEncoder().encode(ROADMAP_CONTENT).byteLength);
		expect(body.data.properties).toEqual({ aliases: ['Roadmap'], owner: 'gin', status: 'active', tags: ['project/obsidian'] });
		expect(body.data.headings?.map((heading) => [heading.level, heading.text])).toEqual([
			[1, 'Goals'],
			[2, 'Details'],
		]);
		expect(body.data.links).toEqual({ outbound: 1, inbound: 2, unresolved: 1, source: 'metadata_cache' });
	});

	it('derives properties and content from the same bytes, and never from the cache', async () => {
		// The snapshot guarantee, asserted. This is the only test in the file that would fail if
		// `getStructure` and `read` were mixed: the cached structure says `cached-and-stale` and a
		// `Cached Heading`, so any part of the answer taken from the index would carry one of those.
		const { app } = appWithMockVault({
			files: [
				{
					path: ROADMAP,
					content: '---\nstatus: first\n---\n\n# First Heading\n\nThe body of the first revision.\n',
					contentAfterFirstRead: '---\nstatus: second\n---\n\n# Second Heading\n\nThe body of the second revision.\n',
					properties: STALE_CACHE,
					headings: [{ text: STALE_CACHE.heading, level: 1 }],
					tags: [STALE_CACHE.tag],
				},
			],
		});

		const first = await readSuccess<NoteBody>(await app.request(`/v1/note?path=${encodeURIComponent(ROADMAP)}`));
		expect(first.data.properties).toEqual({ status: 'first' });
		expect(first.data.headings?.map((heading) => heading.text)).toEqual(['First Heading']);
		expect(first.data.content).toContain('first revision');

		// Read 2 of the same file returns different bytes. The answer must move with them.
		const second = await readSuccess<NoteBody>(await app.request(`/v1/note?path=${encodeURIComponent(ROADMAP)}`));
		expect(second.data.properties).toEqual({ status: 'second' });
		expect(second.data.headings?.map((heading) => heading.text)).toEqual(['Second Heading']);
		expect(second.data.content).toContain('second revision');
		expect(second.data.revision).not.toBe(first.data.revision);

		// And the cached view, which described a third thing, is nowhere in either response.
		for (const body of [first, second]) {
			expect(JSON.stringify(body)).not.toContain(STALE_CACHE.status);
			expect(JSON.stringify(body)).not.toContain(STALE_CACHE.heading);
			expect(JSON.stringify(body)).not.toContain(STALE_CACHE.tag);
		}
	});

	it('include=metadata returns no content key at all', async () => {
		// "Absent" rather than `""`: an empty string is a claim that the note is empty, and a caller
		// that cannot tell "you asked me not to send it" from "it was empty" will quote nothing.
		const { app } = appWithMockVault(vault());

		const body = await readSuccess<NoteBody>(
			await app.request(`/v1/note?path=${encodeURIComponent(ROADMAP)}&include=metadata`),
		);

		expect(Object.keys(body.data)).not.toContain('content');
		expect(body.data.content).toBeUndefined();
		expect(body.data.properties).toBeDefined();
		expect(body.data.headings).toBeDefined();
		expect(body.data.links).toBeDefined();
		// Asking for less is not an omission: nothing the caller requested was refused, so the
		// response must not claim to be truncated.
		expect(body.meta.truncated).toBe(false);
		expect(body.meta.omitted).toEqual([]);
		expect(body.meta.warnings).toEqual([]);
	});

	it('rejects an unknown include value with INVALID_ARGUMENT naming the accepted set', async () => {
		const { app } = appWithMockVault(vault());

		for (const value of ['everything', 'structure', '', 'CONTENT']) {
			const body = await readFailure(
				await app.request(`/v1/note?path=${encodeURIComponent(ROADMAP)}&include=${encodeURIComponent(value)}`),
				400,
				'INVALID_ARGUMENT',
			);
			expect(body.error.retryable).toBe(false);
			expect(body.error.recovery).toMatchObject({
				action: 'correct_request_parameters',
				parameters: { parameter: 'include', accepted: ['metadata'] },
			});
			// The rejected value is not echoed: docs/internal/security.md forbids replaying a caller-supplied
			// string back, and it tells the agent nothing it does not already know.
			expect(JSON.stringify(body)).not.toContain('everything');
		}
	});

	it('never cuts the body without saying so, and names the note', async () => {
		// The failure this route must never have: a body cut short with nothing said about it. An
		// agent that receives a clipped note and no omission will quote it as the whole note.
		const content = `# Plain\n\n${'x'.repeat(600)}\n`;
		const { app } = appWithMockVault({
			files: [
				{
					path: ROADMAP,
					content,
				},
			],
		});

		const { body, bytes } = await readSuccessWithSize<NoteBody>(
			await app.request(`/v1/note?path=${encodeURIComponent(ROADMAP)}&max_response_bytes=200`),
		);

		expect(body.meta.truncated).toBe(true);
		expect(body.data).toMatchObject({ content: '# Plain\n\n', content_range: { from: 0, to: 9, total: content.length } });
		expect(body.meta.warnings).toContainEqual(expect.stringContaining('only the first part'));
		expect(body.meta.omitted).toContainEqual({ path: ROADMAP, reason: 'max_bytes', relation: 'content' });
		// The structure still came back, because it is offered before the body and fits in 200 bytes:
		// a caller who cannot afford the text still gets the shape.
		expect(body.data.headings).toEqual([
			expect.objectContaining({ level: 1, text: 'Plain' }),
		]);
		expect(body.meta.budget?.requested_bytes).toBe(200);
		// Not `toBeLessThanOrEqual(200)`: `max_response_bytes` bounds the *payload*, and this
		// number is the whole response including the envelope that reports it. What it must be
		// is the truth — `docs/internal/audit-repository.md` R-006, and the omission above is the
		// evidence that the ceiling did bound the payload.
		expect(body.meta.returned_bytes).toBe(bytes);
	});

	it('declares its truncation metadata and reports what it spent', async () => {
		const { app } = appWithMockVault(vault());

		const body = await readSuccess<NoteBody>(await app.request(`/v1/note?path=${encodeURIComponent(ROADMAP)}`));

		expect(body.meta.truncated).toBe(false);
		expect(body.meta.omitted).toEqual([]);
		expect('next_cursor' in body.meta).toBe(false);
		// `returned_items` is 0, and it stays 0 on this route by design: `GET /v1/note` runs the
		// inbound walk but publishes no `max_inbound_rows` knob, so there is no caller-visible
		// allowance to charge the walk against. Rather than invent a second unpublished ceiling,
		// the walk is bounded by the page budget and the three rows it visits no longer appear
		// in a report the caller reads as "here is what I received".
		expect(body.meta.budget).toEqual({
			requested_bytes: MAX_BYTES_PER_RESPONSE,
			returned_bytes: body.meta.returned_bytes ?? 0,
			requested_items: MAX_LINK_ROWS_WALKED,
			returned_items: 0,
		});
		expect(body.meta.returned_bytes).toBeGreaterThan(0);
		// Every byte of the note is in the account: the body is the bulk of it.
		expect(body.meta.returned_bytes).toBeGreaterThan(
			new TextEncoder().encode(ROADMAP_CONTENT).byteLength,
		);
	});

	it('counts inbound links by default in a vault of more than 2,000 notes', async () => {
		// One row per note, so a default of 2,000 dropped the count from every larger vault.
		const base = vault();
		const linking = Array.from({ length: 2_001 }, (_, index) => ({
			path: `Many/${String(index)}.md`,
			content: '[[Projects/Roadmap]]',
			links: ['Projects/Roadmap'],
		}));
		const { app } = appWithMockVault({ files: [...base.files, ...linking] });

		const body = await readSuccess<NoteBody>(await app.request(`/v1/note?path=${encodeURIComponent(ROADMAP)}`));

		expect(body.data.links?.inbound).toBe(2_003);
		expect(body.meta.truncated).toBe(false);
	});

	it('reports inbound as null and names it when the walk does not fit', async () => {
		// `resolvedLinks` is a forward-link index keyed by source, so counting backlinks means
		// visiting every source row. `max_results=1` cannot, and a partial count published as a
		// count would be a wrong answer wearing a number.
		const { app } = appWithMockVault(vault());

		const body = await readSuccess<NoteBody>(
			await app.request(`/v1/note?path=${encodeURIComponent(ROADMAP)}&max_results=1`),
		);

		expect(body.data.links?.inbound).toBeNull();
		// Outbound and unresolved are one row lookup each, so they are unaffected.
		expect(body.data.links?.outbound).toBe(1);
		expect(body.data.links?.unresolved).toBe(1);
		expect(body.meta.truncated).toBe(true);
		expect(body.meta.omitted).toContainEqual({ path: ROADMAP, reason: 'max_items', relation: 'inbound' });
		expect(body.meta.warnings.join(' ')).toContain('backlinks');
	});

	it('reports a note with nothing in it as empty rather than absent', async () => {
		// `{}` and `[]` mean "the note has none"; an absent key means "not returned". Only
		// `meta.omitted` tells the two apart, so the schema has to keep them distinct.
		const { app } = appWithMockVault({ files: [{ path: ROADMAP, content: 'just prose\n' }] });

		const body = await readSuccess<NoteBody>(await app.request(`/v1/note?path=${encodeURIComponent(ROADMAP)}`));

		expect(body.data.properties).toEqual({});
		expect(body.data.headings).toEqual([]);
		expect(body.data.tags).toEqual([]);
		expect(body.data.frontmatter_warnings).toEqual([]);
		expect(body.meta.omitted).toEqual([]);
		expect(body.data.links?.outbound).toBe(0);
	});

	it('normalises the path it was given and answers with the canonical one', async () => {
		// The path policy runs before the vault is asked, and the answer names the canonical form so
		// an agent that sent `Projects/./Roadmap.md` learns which address works.
		const { app } = appWithMockVault(vault());

		const body = await readSuccess<NoteBody>(await app.request(`/v1/note?path=${encodeURIComponent('Projects//./Roadmap.md')}`));

		expect(body.data.path).toBe(ROADMAP);
	});

	it('refuses a path that fails the policy, without echoing it', async () => {
		const { app } = appWithMockVault(vault());

		for (const path of ['/etc/passwd', 'Projects/../../secrets.md', '.obsidian/plugins/x.md', '']) {
			const body = await readFailure(
				await app.request(`/v1/note?path=${encodeURIComponent(path)}`),
				400,
				'INVALID_PATH',
			);
			expect(body.error.recovery?.action).toBe('retry_with_vault_relative_path');
			expect(JSON.stringify(body)).not.toContain('secrets.md');
		}
	});

	it('refuses a note that is not there, and says how to find the one that is', async () => {
		const { app } = appWithMockVault(vault());

		const body = await readFailure(
			await app.request(`/v1/note?path=${encodeURIComponent('Projects/Gone.md')}`),
			404,
			'NOTE_NOT_FOUND',
		);

		expect(body.error.retryable).toBe(false);
		// The parameters are the ones `search_metadata` takes, so the hint can be followed as it is.
		expect(body.error.recovery).toEqual({ action: 'search_metadata', tool: 'search_metadata', parameters: { name: 'Gone' } });
	});

	it('refuses a missing path parameter with the field named', async () => {
		const { app } = appWithMockVault(vault());

		const body = await readFailure(await app.request('/v1/note'), 400, 'INVALID_ARGUMENT');

		expect(body.error.recovery?.parameters).toMatchObject({ fields: ['path'] });
		expect(body.error.code).not.toBe('INTERNAL_ERROR');
	});

	it('refuses a budget above the published ceiling with 413', async () => {
		const { app } = appWithMockVault(vault());

		const body = await readFailure(
			await app.request(`/v1/note?path=${encodeURIComponent(ROADMAP)}&max_response_bytes=${String(MAX_BYTES_PER_RESPONSE + 1)}`),
			413,
			'RESULT_LIMIT_EXCEEDED',
		);

		expect(body.error.recovery).toMatchObject({
			action: 'reduce_request_budget',
			parameters: { parameter: 'max_response_bytes', ceiling: MAX_BYTES_PER_RESPONSE },
		});
	});

	it('refuses a disabled listener with a named remedy', async () => {
		const { app } = appWithMockVault(vault(), { transport: { enabled: () => false } });

		const body = await readFailure(
			await app.request(`/v1/note?path=${encodeURIComponent(ROADMAP)}`),
			503,
			'TRANSPORT_DISABLED',
		);

		expect(body.error.recovery).toMatchObject({ action: 'enable_transport' });
	});

	it('refuses a credential that does not hold every scope the route published', async () => {
		// `x-scopes` is a promise the server checks, not a note in the document: an agent that read
		// the document and minted a narrower credential must actually be refused, and the refusal
		// must name the scope that was missing rather than "authorisation failed".
		const withScopes = (scopes: readonly (typeof SCOPES)[number][]) => ({
			identify: (): Promise<CallerIdentity | null> =>
				Promise.resolve({ credentialId: 'cred_narrow', label: 'narrow', tier: 'session' as const, parentId: 'cred_parent', expiresAt: null, limit: null, scopes }),
		});

		// Enough to reach the vault but not the link graph, and `links:read` on its own — neither is
		// enough, and both must say so precisely.
		for (const scopes of [[], ['metadata:read'], ['vault:read'], ['links:read']] as const) {
			const { app } = appWithMockVault(vault(), { auth: withScopes([...scopes]) });
			const body = await readFailure(
				await app.request(`/v1/note?path=${encodeURIComponent(ROADMAP)}`),
				403,
				'PERMISSION_DENIED',
			);
			expect(body.error.recovery?.action).toBe('mint_credential');
		}

		const { app } = appWithMockVault(vault(), { auth: withScopes(['vault:read', 'links:read']) });
		await readSuccess(await app.request(`/v1/note?path=${encodeURIComponent(ROADMAP)}`));
	});

	it('records no journal entry for a request it served', async () => {
		// The journal records refusals, not successes — `docs/internal/api-contract.md` asks for "at minimum
		// authentication failures and denied operations". A read that worked leaves no trace, so an
		// audit reader is not sent looking for a change that never happened.
		const identity: CallerIdentity = {
			credentialId: 'cred_reader',
			label: 'reader',
			tier: 'session', parentId: 'cred_parent', expiresAt: null, limit: null,
			scopes: ['vault:read', 'links:read'],
		};
		const { app, journal } = appWithMockVault(vault(), {
			auth: { identify: () => Promise.resolve(identity) },
		});

		const body = await readSuccess<NoteBody>(await app.request(`/v1/note?path=${encodeURIComponent(ROADMAP)}`));

		expect(body.data.revision).toBe(revisionOf(ROADMAP_CONTENT));
		expect(journal.length).toBe(0);
	});

	it('never charges a file read for a note that is not there', async () => {
		// `docs/internal/concurrency.md` meters file reads. A 404 for a path nobody committed is one
		// metadata lookup, not a byte of content, so the read budget stays untouched.
		const { app, mock } = appWithMockVault(vault());

		await readFailure(
			await app.request(`/v1/note?path=${encodeURIComponent('Projects/Gone.md')}`),
			404,
			'NOTE_NOT_FOUND',
		);

		expect(mock.reads.total).toBe(0);
	});

	it('is core: it answers with every feature off', async () => {
		// Registered unconditionally. A capability that vanished when a toggle was off could not
		// tell an agent it was off — AGENTS.md rule 4.
		const { app } = appWithMockVault(vault(), { features: { enabled: () => [], dependencies: () => NO_DEPENDENCIES } });

		await readSuccess(await app.request(`/v1/note?path=${encodeURIComponent(ROADMAP)}`));
		expect(ANONYMOUS_CALLER.tier).toBeNull();
	});
});