/**
 * `POST /v1/context` — one note's context, byte-budgeted, with every omission declared.
 *
 * ## What this file is for
 *
 * `docs/internal/context-retrieval.md` names the failure this endpoint exists to prevent, and it is not about
 * retrieval: it is **undeclared partiality**. A client assembling context itself stops when it hits
 * its own limit, and the caller cannot tell what was never fetched — so it reports a partial picture
 * as a complete one. Every test below is about whether the answer is honest about what it left out.
 *
 * ## The three cases that matter
 *
 * | Property | Case |
 * | --- | --- |
 * | A part that did not fit is named, not silently absent | "names a neighbour it dropped for budget" |
 * | A refused call is journalled | "records the refusal in the audit journal" |
 * | An unserved include is a typed refusal, not an unknown field | "refuses `similar` without claiming the field is unknown" |
 *
 * ## The second row is only possible because of `56a3c56`
 *
 * The `context` toggle is **off by default**, and the feature gate is enforced inside the assembler
 * rather than in the chain — AGENTS.md rule 5 puts feature enforcement in the core service layer "so
 * HTTP and MCP cannot disagree". So the refusal happens on the handler's failure path.
 *
 * That path was broken: Hono's `compose()` catches a handler's throw one dispatch level below the
 * route's middleware and routes it to `onError`, so the journal observer never saw it and no route
 * could ever produce an entry. This test is the reason that stays fixed — with the reporting line in
 * `errorHandlerFor` removed, it fails, and nothing else in the suite does.
 */

import { describe, expect, it } from 'vitest';

import { MAX_BYTES_PER_RESPONSE } from '../../src/core/limits.js';
import { ChangeJournal } from '../../src/core/journal.js';
import type { FeatureId } from '../../src/toggles.js';
import { TRANSPORT_ON, appWithMockVault, readFailure, readSuccess, readSuccessWithSize } from './fixtures.js';
import { NO_DEPENDENCIES } from '../../src/core/dependencies.js';
import type { MockVaultFixture } from '../mocks/obsidian.js';

const VAULT: MockVaultFixture = {
	files: [
		{
			path: 'Projects/Roadmap.md',
			content: '# Goals\n\nShip the API.\n\n## Dependencies\n\nSee [[Projects/Research]].\n',
			tags: ['#project'],
			// The mock's link index is **declared**, not derived from the content. `links.test.ts`
			// says so: a fixture that relied on the harness parsing `[[…]]` would be testing the
			// harness. Declaring it keeps these assertions about the route.
			links: ['Projects/Research', 'Projects/Archive'],
		},
		{ path: 'Projects/Research.md', content: '# Notes\n\nThe research notes.\n' },
		{ path: 'Projects/Archive.md', content: '# Old plan\n' },
	],
};

/** `[["Projects/Roadmap.md", { include: ["headings"] }]]` — a valid request with one override. */
function requestBody(path: string, overrides: Record<string, unknown> = {}): unknown {
	return { path, purpose: 'test', include: ['headings'], ...overrides };
}

function post(body: unknown): Request {
	return new Request('http://localhost/v1/context', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body),
	});
}

/**
 * An app with the `context` feature **on**.
 *
 * Off is the shipped default, and `tests/contract/features.test.ts` covers the refusal. Every
 * success case here needs it enabled, and building the app per test keeps one test's enabled toggle
 * from leaking into another's assertions.
 */
function contextApp(journal?: ChangeJournal, enabled: readonly FeatureId[] = ['context']) {
	return appWithMockVault(VAULT, {
		transport: TRANSPORT_ON,
		...(journal === undefined ? {} : { journal }),
		features: { enabled: () => enabled, dependencies: () => NO_DEPENDENCIES },
	});
}

/**
 * The `data` payload only.
 *
 * `readSuccess` already types `meta` — `truncated`, `omitted`, `budget`, `warnings` — so declaring
 * them again here would be a second definition of a shape the harness already owns, and the two
 * would drift the first time core added a field.
 */
interface ContextData {
	readonly path: string;
	readonly revision: string;
	readonly omitted: readonly { path: string; reason: string; relation?: string }[];
	readonly content?: string;
	readonly properties?: Readonly<Record<string, unknown>>;
	readonly headings?: readonly { level: number; text: string }[];
	readonly graph?: {
		readonly outbound: readonly { target: string; link_count: number }[];
		readonly inbound: readonly { source: string }[];
		readonly source: string;
	};
	readonly neighbours?: readonly { path: string; excerpt: string }[];
}

/* ------------------------------------------------------------------------- *
 * The happy path, and the shapes that must be present
 * ------------------------------------------------------------------------- */

describe('POST /v1/context', () => {
	it('returns the bundle with truncation and budget metadata on every response', async () => {
		const { app } = contextApp();
		const response = await app.request(post(requestBody('Projects/Roadmap.md')));
		const body = await readSuccess<ContextData>(response);

		expect(body.data.path).toBe('Projects/Roadmap.md');
		expect(body.data.revision).toMatch(/^sha256:[0-9a-f]{64}$/);

		// Core's content metadata is required here, so these cannot be absent on a content
		// response. An agent that cannot see what a call cost has to discover the ceiling by
		// hitting it.
		expect(body.meta).toHaveProperty('truncated');
		expect(body.meta).toHaveProperty('omitted');
		expect(body.meta.budget?.requested_bytes ?? 0).toBeGreaterThan(0);
		expect(body.meta.budget?.returned_bytes ?? 0).toBeGreaterThan(0);
	});

	it('omits a part the caller did not ask for, rather than returning it empty', async () => {
		const { app } = contextApp();
		const body = await readSuccess<ContextData>(
			await app.request(post(requestBody('Projects/Roadmap.md', { include: ['headings'] }))),
		);

		// Absent, not empty: "not asked about" and "asked and there was none" are different
		// answers, and only the first is true.
		expect(body.data).not.toHaveProperty('content');
		expect(body.data).not.toHaveProperty('properties');
		expect(body.data).not.toHaveProperty('graph');
		expect(body.data).not.toHaveProperty('neighbours');
		// The part that *was* asked for is there.
		expect(body.data.headings?.[0]?.text).toBe('Goals');
	});

	it('returns content when asked, and the same revision the structure came from', async () => {
		const { app } = contextApp();
		const body = await readSuccess<ContextData>(
			await app.request(post(requestBody('Projects/Roadmap.md', { include: ['content', 'headings'] }))),
		);

		expect(body.data.content).toContain('Ship the API');
		expect(body.data.headings?.map((h) => h.text)).toEqual(['Goals', 'Dependencies']);
	});

	it('reads the note once, so structure and content cannot come from different revisions', async () => {
		// `docs/internal/context-retrieval.md`, "Structure and content come from the same revision": an
		// agent that computes an edit against a structure that no longer matches the text is the
		// failure this guarantees against. One read is how it is guaranteed.
		const { app, mock } = contextApp();
		await app.request(post(requestBody('Projects/Roadmap.md', { include: ['content', 'headings', 'properties'] })));

		expect(mock.reads.total).toBe(1);
	});
});

/* ------------------------------------------------------------------------- *
 * Omissions — the reason the endpoint exists
 * ------------------------------------------------------------------------- */

describe('declared partiality', () => {
	it('names a neighbour it dropped for budget, so a partial answer is not a whole one', async () => {
		// The central property. Without it, an agent that includes 2 of 5 neighbours and reports
		// "the project depends on X and Y" is indistinguishable from one that checked everything.
		const { app } = contextApp();
		// `max_results: 1` with two linked notes: one is returned, the other cannot be, and the
		// caller is told which and why rather than receiving a short list that looks complete.
		const response = await app.request(
			post(requestBody('Projects/Roadmap.md', { include: ['neighbours'], max_results: 1 })),
		);
		const body = await readSuccess<ContextData>(response);

		expect(body.data.neighbours).toHaveLength(1);
		expect(body.meta.truncated).toBe(true);
		expect((body.meta.omitted ?? []).length).toBeGreaterThan(0);
		for (const item of body.meta.omitted ?? []) {
			expect(item.reason).toBeTruthy();
			expect(item.path).toBeTruthy();
		}
		// The dropped note is **named**, not merely counted: "I left one out" is not actionable,
		// "I left out Projects/Research.md" is. Which of the two drops is not asserted — both have
		// `link_count: 1`, so the order falls back to path and pinning it here would test the
		// tie-break rather than the declaration.
		const returnedPaths = (body.data.neighbours ?? []).map((n) => n.path);
		for (const item of body.meta.omitted ?? []) {
			expect(returnedPaths).not.toContain(item.path);
			expect(item.reason).toBe('max_items');
		}
	});

	it('lists the same omissions at data.omitted and meta.omitted', async () => {
		// Two places, one list, built once. `docs/internal/context-retrieval.md` documents it at
		// `data.omitted` because that is where a reader of the bundle looks; `meta.omitted` is where
		// every other route in this API reports it. An agent reading either must get the same answer.
		const { app } = contextApp();
		const response = await app.request(
			post(requestBody('Projects/Roadmap.md', { include: ['neighbours'], max_results: 1 })),
		);
		const body = await readSuccess<ContextData>(response);

		expect(body.data.omitted.length).toBeGreaterThan(0);
		expect(body.data.omitted.map((item) => item.path).sort()).toEqual(
			(body.meta.omitted ?? []).map((item) => item.path).sort(),
		);
	});

	it('reports no truncation and no omissions when everything fits', async () => {
		const { app } = contextApp();
		const body = await readSuccess<ContextData>(
			await app.request(post(requestBody('Projects/Roadmap.md', { include: ['headings'] }))),
		);

		// Absent, not empty: "nothing was dropped" is the ordinary answer, and a client must be
		// able to tell it from "we did not look".
		expect(body.meta.truncated).toBe(false);
		expect(body.meta.omitted ?? []).toEqual([]);
	});
});

/* ------------------------------------------------------------------------- *
 * The toggle, and the refusals it buys
 * ------------------------------------------------------------------------- */

describe('a note that 900 others link to', () => {
	const names = Array.from({ length: 900 }, (_, index) => `Folder/Working note ${String(index)}`);
	const files = [
		{ path: 'Star.md', content: '# Star\n' },
		...names.map((name) => ({ path: `${name}.md`, content: '[[Star]] and some words around it.\n', links: ['Star'] })),
	];

	it.each([['links', 1_500], ['neighbours', 8_000]])('keeps %s near the limit asked for', async (include, most) => {
		const { app } = appWithMockVault({ files }, {
			transport: TRANSPORT_ON,
			features: { enabled: () => ['context'], dependencies: () => NO_DEPENDENCIES },
		});
		const { body, bytes } = await readSuccessWithSize<{ graph?: object }>(
			await app.request(post(requestBody('Star.md', { include: [include], max_response_bytes: 2_000 }))),
		);
		expect(bytes).toBeLessThan(most);
		expect(body.meta.truncated).toBe(true);
		expect(body.data.graph).toBeUndefined();
		expect(body.meta.warnings.join(' ')).toContain('read_note_links');
	});
});

describe('the context feature toggle', () => {
	it('refuses with FEATURE_DISABLED when the toggle is off, naming the toggle', async () => {
		// Off is the shipped default. The refusal must be actionable, not a 404 or an empty bundle.
		const { app } = appWithMockVault(VAULT, { transport: TRANSPORT_ON });
		const response = await app.request(post(requestBody('Projects/Roadmap.md')));
		const failure = await readFailure(response, 503, 'FEATURE_DISABLED');

		// The remedy is what the caller acts on, so that is what is asserted — the message is the
		// human-facing label ("Context assembly") and asserting prose would test a copy string.
		expect(failure.error.recovery?.action).toBe('enable_feature');
		expect(failure.error.recovery?.parameters?.['feature']).toBe('context');
	});

	it('records that refusal in the audit journal', async () => {
		// **The case that only works because of `56a3c56`.** The feature gate lives in the
		// assembler, not the chain, so the refusal happens on the handler's failure path — and
		// Hono's `compose()` routes that path to `onError` without the route's middleware ever
		// seeing it. Before the fix, this journal stayed empty and `docs/internal/api-contract.md`'s "never
		// an empty endpoint" was false.
		const journal = new (await import('../../src/core/journal.js')).ChangeJournal();
		const { app } = appWithMockVault(VAULT, { transport: TRANSPORT_ON, journal });

		await app.request(post(requestBody('Projects/Roadmap.md')));

		const entries = journal.query({ limit: 10 }).entries;
		expect(entries).toHaveLength(1);
		expect(entries[0]?.operation).toBe('request_rejected');
		expect(entries[0]?.code).toBe('FEATURE_DISABLED');
		// Per-route attribution, which the hop through `onError` could have lost.
		expect(entries[0]?.detail['operation_id']).toBe('read_context');
	});
});

describe('the journal records both outcomes', () => {
	/**
	 * A **served** read is journalled too, under its own operation.
	 *
	 * `docs/internal/context-retrieval.md` decides this explicitly: a served read is not
	 * `request_rejected` (nothing was refused), not `write_planned`, and above all not
	 * `write_applied`. The journal is the substrate `undo` is defined against, so an entry that
	 * misdescribes what happened cannot be told apart from a real one afterwards.
	 *
	 * Asserted here because the promise is otherwise unguarded: the operation is in the published
	 * enum, so a reader of `/v1/audit` sees a filter value that nothing ever writes. That is a
	 * contract that promises a distinction and then never makes one.
	 */
	it('records a served read under its own operation, with the purpose and the spend', async () => {
		const journal = new ChangeJournal();
		const { app } = contextApp(journal);

		const response = await app.request(
			post(requestBody('Projects/Roadmap.md', { purpose: 'summarise dependencies' })),
		);
		expect(response.status).toBe(200);

		const entries = journal.query({ limit: 10 }).entries;
		expect(entries).toHaveLength(1);
		const [entry] = entries;
		expect(entry?.operation).toBe('context_served');
		expect(entry?.result).toBe('accepted');
		expect(entry?.path).toBe('Projects/Roadmap.md');
		// The two questions the entry exists to answer: why, and what it cost.
		expect(entry?.detail['purpose']).toBe('summarise dependencies');
		expect(entry?.detail['returned_bytes'] ?? 0).toBeGreaterThan(0);
	});

	it('keeps the two entry kinds distinguishable in one journal', async () => {
		// The refusal and the success land in the same log, so they have to be told apart by
		// `operation` and not merely by `result`. Before the `56a3c56` fix the refusal produced no
		// entry at all, and a journal holding only successes looks exactly like a journal where the
		// feature is always on.
		const journal = new ChangeJournal();
		const off = appWithMockVault(VAULT, { transport: TRANSPORT_ON, journal });
		await off.app.request(post(requestBody('Projects/Roadmap.md')));
		await contextApp(journal).app.request(post(requestBody('Projects/Roadmap.md')));

		const operations = journal.query({ limit: 10 }).entries.map((entry) => entry.operation);
		expect(operations.sort()).toEqual(['context_served', 'request_rejected']);
	});

	/**
	 * `meta.warnings` says only what this route measured.
	 *
	 * An earlier draft of this route called the note route's `advisoryWarnings` and passed
	 * `inboundIncomplete: false, unrepresentableProperties: 0`. That was not a neutral placeholder:
	 * the context assembler **already reports the truncated inbound walk itself**, with its own
	 * omission and its own wording, so the `false` was a claim about a condition it never checked,
	 * fed to a function whose entire purpose is honesty.
	 *
	 * Asserted as an absence, on a note whose frontmatter **does** produce a warning — so the
	 * advisory path is exercised rather than skipped. On a note with clean frontmatter the list is
	 * empty and the assertion would hold whatever the route put there, which is the version of this
	 * test that passed while the fabricated pair was still in the code.
	 */
	it('reports no warning about a narrowing pass this route does not perform', async () => {
		const { app } = appWithMockVault(
			{ files: [{ path: 'Projects/Broken.md', content: '---\ntitle: x\n\n# Body\n' }] },
			{ transport: TRANSPORT_ON, features: { enabled: () => ['context'], dependencies: () => NO_DEPENDENCIES } },
		);
		const response = await app.request(
			post({
				path: 'Projects/Broken.md',
				purpose: 'test',
				include: ['content', 'properties'],
			}),
		);
		const body = await readSuccess<ContextData>(response);

		// A warning *is* present here — the frontmatter one — so this is a check on the list's
		// contents rather than on the list being empty.
		expect(body.meta.warnings.length).toBeGreaterThan(0);
		const warnings = body.meta.warnings.join(' ').toLowerCase();
		expect(warnings).not.toContain('could not be represented');
		expect(warnings).not.toContain('inbound link count');
		expect(warnings).not.toContain('max_items');
	});

	it('surfaces a frontmatter warning, because this route reads frontmatter', async () => {
		// The one warning this route genuinely can have. It is rendered by the **shared** prose in
		// `advisories.ts`, not a second copy of it — `src/core/context/service.ts:452` returns ids
		// rather than prose precisely so two renderings cannot drift.
		const { app } = appWithMockVault(
			{ files: [{ path: 'Projects/Broken.md', content: '---\ntitle: x\n\n# Body\n' }] },
			{ transport: TRANSPORT_ON, features: { enabled: () => ['context'], dependencies: () => NO_DEPENDENCIES } },
		);
		const response = await app.request(
			post({
				path: 'Projects/Broken.md',
				purpose: 'test',
				include: ['content', 'properties'],
			}),
		);
		const body = await readSuccess<ContextData>(response);

		expect(body.meta.warnings.length).toBeGreaterThan(0);
		expect(body.meta.warnings.join(' ').toLowerCase()).toContain('never closed');
	});
});

describe('refusals', () => {
	it('refuses `similar` with FEATURE_DISABLED while the search toggle is off', async () => {
		// **The first of two conditions, and the more useful one.** `similar` is gated on `search`,
		// so with that toggle off the caller is told to flip it — which is a remedy they can act on.
		const { app } = contextApp();
		const failure = await readFailure(
			await app.request(post(requestBody('Projects/Roadmap.md', { include: ['similar'] }))),
			503,
			'FEATURE_DISABLED',
		);
		expect(failure.error.recovery?.parameters?.['feature']).toBe('search');
	});

	it('refuses `similar` with OPERATION_NOT_FOUND once the search toggle is on', async () => {
		// **The second condition, and the one that names this build.** The toggle is on and it
		// still cannot work, because there is no semantic expansion to serve. `assertServed` runs
		// before the toggle is consulted precisely so this answer wins over `FEATURE_DISABLED`:
		// telling a caller to flip a switch that will not fix it is the worse of the two mistakes.
		//
		// Neither is `INVALID_ARGUMENT`: `similar` is **in the contract**, so a caller that sends
		// a value the contract names must not be told the field is unknown.
		const { app } = contextApp(undefined, ['context', 'search']);
		const response = await app.request(post(requestBody('Projects/Roadmap.md', { include: ['similar'] })));

		expect(response.status).not.toBe(400);
		const failure = await readFailure(response, 404, 'OPERATION_NOT_FOUND');
		expect(failure.error.message).toContain('similar');
	});

	it('refuses a path the vault does not hold, naming the note rather than the bundle', async () => {
		const { app } = contextApp();
		// The code, not a recovery hint: `NOTE_NOT_FOUND` from the vault port carries `details`
		// and no remedy, because "the note you named is not here" is not something the caller can
		// fix by retrying differently.
		await readFailure(await app.request(post(requestBody('Projects/Missing.md'))), 404, 'NOTE_NOT_FOUND');
	});

	it('refuses an empty include list rather than returning an empty bundle', async () => {
		// An agent that sends `include: []` has asked for nothing. Answering with an empty bundle
		// would report "this note has no context" rather than "you asked for no context", which is
		// the same distinction the absent-vs-empty cases above are about.
		const { app } = contextApp();
		const response = await app.request(post(requestBody('Projects/Roadmap.md', { include: [] })));

		expect(response.status).toBe(400);
		await readFailure(response, 400, 'INVALID_ARGUMENT');
	});

	it('refuses a budget above the published ceiling', async () => {
		const { app } = contextApp();
		const response = await app.request(
			post(requestBody('Projects/Roadmap.md', { max_response_bytes: MAX_BYTES_PER_RESPONSE + 1 })),
		);

		expect(response.status).toBe(413);
		await readFailure(response, 413, 'RESULT_LIMIT_EXCEEDED');
	});

	it('refuses a purpose that exceeds the bound it publishes', async () => {
		// Bounded because it is **stored and served back** in the audit journal. A field that is
		// persisted has a size.
		const { app } = contextApp();
		const response = await app.request(post(requestBody('Projects/Roadmap.md', { purpose: 'x'.repeat(513) })));

		expect(response.status).toBe(400);
		await readFailure(response, 400, 'INVALID_ARGUMENT');
	});

	it('refuses a traversal path at the boundary every other route reads through', async () => {
		// Normalised by the injected `PathNormaliser`, not by a local rule. A second policy here
		// would be a second set of rules free to disagree about traversal — and the one that loses
		// is the one that matters.
		const { app } = contextApp();
		const response = await app.request(post(requestBody('../escape.md')));

		expect(response.status).toBe(400);
		await readFailure(response, 400, 'INVALID_PATH');
	});

	it('refuses a Content-Type other than application/json', async () => {
		const { app } = contextApp();
		const response = await app.request(
			new Request('http://localhost/v1/context', {
				method: 'POST',
				headers: { 'content-type': 'text/plain' },
				body: 'path=Projects/Roadmap.md',
			}),
		);

		expect(response.status).toBe(415);
		await readFailure(response, 415, 'UNSUPPORTED_MEDIA_TYPE');
	});
});

/* ------------------------------------------------------------------------- *
 * The declared schema
 * ------------------------------------------------------------------------- */

describe('the declared schema', () => {
	it('names every include the contract advertises, so a caller is never surprised by an enum', async () => {
		const { CONTEXT_INCLUDE_VALUES } = await import('../../src/core/context/includes.js');
		const document = (await import('../../src/contract/document.js')).buildContract().document;
		const schema = document.components?.schemas?.['ContextRequest'] as
			| { properties?: { include?: { items?: { enum?: string[] } } } }
			| undefined;

		// The schema's enum is the service's vocabulary, so adding a value there is accepted here
		// without a second edit. Asserted against the generated document rather than the source,
		// because the document is what an agent reads.
		expect(schema?.properties?.include?.items?.enum?.sort()).toEqual([...CONTEXT_INCLUDE_VALUES].sort());
	});
});
/**
 * `/v1/context` narrows its frontmatter, as the note routes do.
 *
 * `docs/internal/audit-repository.md` R-009: the assembler returns the raw YAML map and the route
 * published it unchanged, so `!!omap` left as `{}`, a wrong value wearing the shape of a correct one.
 *
 * `appWithMockVault` directly rather than `contextApp`, because the fixture has to be the
 * note under test; `contextApp` serves the shared `VAULT`.
 */
describe('POST /v1/context — frontmatter is narrowed to what JSON can carry', () => {
	async function askAbout(properties: string): Promise<Response> {
		const { app } = appWithMockVault(
			{ files: [{ path: 'Alpha.md', content: `---\n${properties}\n---\n\n# Alpha\n` }] },
			{
				transport: TRANSPORT_ON,
				features: { enabled: () => ['context'], dependencies: () => NO_DEPENDENCIES },
			},
		);
		return await app.request(post(requestBody('Alpha.md', { include: ['properties'] })));
	}

	it('turns a YAML number JSON cannot carry into null and says how many values it could not represent', async () => {
		const response = await askAbout('ratio: .nan\ncreated: 2024-01-01');
		const body = (await response.json()) as {
			data: { properties: Record<string, unknown> };
			meta: { warnings: string[] };
		};

		expect(response.status).toBe(200);
		expect(body.data.properties).toEqual({ ratio: null, created: '2024-01-01' });
		expect(body.meta.warnings.join(' ')).toContain('could not be represented');
	});

	it('leaves an ordinary scalar exactly as the note wrote it', async () => {
		const response = await askAbout('status: active\ncount: 3');
		const body = (await response.json()) as {
			data: { properties: Record<string, unknown> };
			meta: { warnings: string[] };
		};

		expect(body.data.properties).toEqual({ count: 3, status: 'active' });
		expect(body.meta.warnings.join(' ')).not.toContain('could not be represented');
	});
});
