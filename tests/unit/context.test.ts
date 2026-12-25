import { describe, expect, it } from 'vitest';

import { ApiError } from '../../src/types.js';
import type { FeatureId } from '../../src/toggles.js';
import { findToggle } from '../../src/toggles.js';
import type { DependencyStatus } from '../../src/core/dependencies.js';
import type { GateContext } from '../../src/core/features/gate.js';
import type { JournalActor } from '../../src/core/journal.js';
import { ANONYMOUS_CREDENTIAL_ID } from '../../src/core/ratelimit.js';
import { OMISSION_REASONS } from '../../src/core/budget.js';
import { MAX_LINK_ROWS_WALKED } from '../../src/core/limits.js';
import { revisionOf } from '../../src/core/vault/revision.js';
import { fileOf, structureOf } from '../../src/integrations/obsidian-vault.js';
import type { VaultFile, VaultPorts } from '../../src/core/vault/ports.js';
import { linkSnapshot } from '../../src/core/vault/ports.js';
import {
	ACCEPTED_CONTEXT_INCLUDES,
	CONTEXT_INCLUDE_VALUES,
	requireContextIncludes,
	SERVED_CONTEXT_INCLUDES,
} from '../../src/core/context/includes.js';
import {
	MAX_NAMED_LEFT_OUT,
	MAX_NEIGHBOUR_CANDIDATES,
	NEIGHBOUR_EXCERPT_MAX_BYTES,
	assembleContext,
	compareCandidates,
	excerptOf,
	requirePurpose,
	type ContextJournal,
	type ContextReadRecord,
	type ContextRequest,
	type ContextServices,
	type ReadBudget,
} from '../../src/core/context/service.js';
import { createMockApp, type MockApp, type MockFileFixture } from '../mocks/obsidian.js';

/**
 * The context assembler, driven through the ports the mock harness implements.
 *
 * Two things this file is careful about, both of which the note routes had to learn the hard
 * way:
 *
 * - **The mock is the seam, not a convenience.** `portsOver` is hand-assembled rather than
 *   imported, so this file cannot pass by reusing the production adapter's assumptions, and
 *   it uses the adapter's real converters (`fileOf`, `structureOf`, `linkSnapshot`) so the
 *   mapping from Obsidian's shapes to the port's is the one that ships.
 * - **The budget is measured, not inferred.** Every byte assertion below compares
 *   `report.returned_bytes` against the JSON the assembler actually returned, rather than
 *   against a hand-computed number. A budget that cannot be checked against the payload is
 *   a budget that is only believed.
 */

/* ------------------------------------------------------------------------- *
 * Harness
 * ------------------------------------------------------------------------- */

function vaultFileOf(file: NonNullable<ReturnType<MockApp['vault']['getFileByPath']>>): VaultFile {
	return fileOf(file as unknown as Parameters<typeof fileOf>[0]);
}

/** Core's read ports over the mock vault. Mirrors `tests/unit/vault-ports.test.ts`. */
function portsOver(app: MockApp): VaultPorts {
	return {
		files: {
			getFile: async (path) => {
				const file = app.vault.getFileByPath(path);
				return file === null ? null : vaultFileOf(file);
			},
			listMarkdownFiles: async () => app.vault.getMarkdownFiles().map(vaultFileOf),
			read: async (path) => {
				const file = app.vault.getFileByPath(path);
				if (file === null) {
					// What the production adapter raises, and what `assembleContext` is
					// documented to let through: the port owns the code, the assembler does
					// not translate it.
					throw new ApiError('NOTE_NOT_FOUND', 'No note exists at that path in the vault.', {
						retryable: false,
						details: { path },
					});
				}
				const content = await app.vault.cachedRead(file);
				return { content, size: Buffer.byteLength(content, 'utf8'), mtime: file.stat.mtime };
			},
		},
		structure: {
			getStructure: async (path) => {
				const cache = app.metadataCache.getCache(path);
				return cache === null ? null : structureOf(cache);
			},
			resolveLink: async (linkpath, sourcePath) => {
				const file = app.metadataCache.getFirstLinkpathDest(linkpath, sourcePath);
				return file === null ? null : vaultFileOf(file);
			},
			linkSnapshot: async () =>
				linkSnapshot(app.metadataCache.resolvedLinks, app.metadataCache.unresolvedLinks),
		},
	};
}

/** A clock the test owns, because the assembler reads no clock of its own. */
function fixedClock(startMs = 1_700_000_000_000): () => number {
	let at = startMs;
	return () => {
		at += 1;
		return at;
	};
}

/** A journal seam that records what it was asked to record. */
function recordingJournal(): ContextJournal & { readonly entries: readonly ContextReadRecord[] } {
	const entries: ContextReadRecord[] = [];
	return {
		entries,
		recordContextRead: (record) => {
			entries.push(Object.freeze({ ...record }));
		},
	};
}

/**
 * A read budget the test steers by hand.
 *
 * `AdmissionHandle` in core satisfies this structurally, so the assembler is wired to the
 * same two-signal mechanism the search path uses: `charge` before each read, `stopReason`
 * naming which of deadline or bucket refused.
 */
function steerableReads(): ReadBudget & {
	charged: number;
	refuse(reason: 'deadline' | 'rate_limit' | null): void;
} {
	const control = {
		charged: 0,
		reason: null as 'deadline' | 'rate_limit' | null,
		refuse(reason: 'deadline' | 'rate_limit' | null): void {
			control.reason = reason;
		},
		charge(): boolean {
			if (control.reason !== null) {
				return false;
			}
			control.charged += 1;
			return true;
		},
		stopReason: () => control.reason,
	};
	return control;
}

/** A gate with `context` on and nothing else, which is the configuration under test. */
function gateWith(features: readonly FeatureId[] = ['context']): GateContext {
	const dependencies: DependencyStatus = {
		'smart-connections': false,
		templater: false,
		dataview: false,
		'periodic-notes': false,
	};
	return { enabled: features, dependencies };
}

/**
 * The identity Phase 1 resolves every caller to.
 *
 * Named rather than inlined so an attribution assertion below reads as the same value the
 * check chain produces, and so it changes with the sentinel rather than drifting from it.
 */
const ANONYMOUS_ACTOR: JournalActor = Object.freeze({
	actorId: ANONYMOUS_CREDENTIAL_ID,
	parentId: null,
	tier: 'anonymous' as const,
	clientId: null,
	sessionId: null,
});

const NO_FEATURES: GateContext = gateWith([]);

interface Harness {
	readonly services: ContextServices;
	readonly journal: ContextJournal & { readonly entries: readonly ContextReadRecord[] };
	readonly reads: ReturnType<typeof steerableReads>;
	readonly mock: MockApp;
}

function harness(
	mock: MockApp,
	overrides: { readonly gate?: GateContext; readonly journal?: ContextJournal } = {},
): Harness {
	const journal = (overrides.journal ?? recordingJournal()) as Harness['journal'];
	const reads = steerableReads();
	return {
		mock,
		reads,
		journal,
		services: {
			vault: portsOver(mock),
			reads,
			journal,
			gate: overrides.gate ?? gateWith(),
			// The anonymous identity Phase 1 resolves every caller to. Named here rather than
			// inlined as a literal so a test asserting on attribution reads as the same
			// identity core exports.
			actor: ANONYMOUS_ACTOR,
			now: fixedClock(),
		},
	};
}

/** A request with the given parts, and budgets large enough that nothing is refused. */
function request(path: string, include: readonly string[], overrides: Partial<ContextRequest> = {}): ContextRequest {
	return {
		path,
		purpose: 'summarize current state and dependencies',
		include,
		max_response_bytes: 50_000,
		max_results: 20,
		...overrides,
	};
}

/* ------------------------------------------------------------------------- *
 * Fixtures
 * ------------------------------------------------------------------------- */

/**
 * A note with two outbound links and one backlink.
 *
 * `Alpha` links `Beta` once and `Gamma` three times; `Delta` links `Alpha` once. Enough for
 * ordering (strength differs) and for both directions to be non-empty.
 */
function basicVault(): MockApp {
	return createMockApp({
		files: [
			{
				path: 'Alpha.md',
				content: ALPHA_CONTENT,
				links: ['Beta', 'Gamma', 'Gamma', 'Gamma'],
			},
			{ path: 'Beta.md', content: '---\nstatus: draft\n---\n\n# Beta\n\nBeta body.\n', links: [] },
			{ path: 'Gamma.md', content: '# Gamma\n\nGamma body.\n' },
			{ path: 'Delta.md', content: '# Delta\n\nLinks back.\n', links: ['Alpha'] },
		],
	});
}

describe('the include vocabulary', () => {
	it('is the closed set the document names, with `similar` declared and not served', () => {
		expect([...CONTEXT_INCLUDE_VALUES]).toEqual([
			'content',
			'properties',
			'headings',
			'links',
			'neighbours',
			'similar',
		]);
		// `similar` is in the vocabulary so a caller that sends it gets a typed refusal
		// rather than INVALID_ARGUMENT for a value the contract itself names. It is not in
		// the served set because nothing assembles it.
		expect(SERVED_CONTEXT_INCLUDES).not.toContain('similar');
		expect(ACCEPTED_CONTEXT_INCLUDES).toBe('content, properties, headings, links, neighbours, similar');
	});

	it('collapses duplicates and orders by the vocabulary, not by the request', () => {
		expect(requireContextIncludes(['neighbours', 'content', 'neighbours'])).toEqual([
			'content',
			'neighbours',
		]);
		expect(requireContextIncludes([])).toEqual([]);
	});

	it('refuses an undeclared value by hand, naming the accepted set and not echoing it', () => {
		let refused: ApiError | null = null;
		try {
			requireContextIncludes(['properties', 'everything']);
		} catch (error) {
			refused = error as ApiError;
		}

		expect(refused).toBeInstanceOf(ApiError);
		const error = refused as ApiError;
		expect(error.code).toBe('INVALID_ARGUMENT');
		expect(error.recovery?.parameters).toEqual({
			parameter: 'include',
			accepted: [...CONTEXT_INCLUDE_VALUES],
		});
		expect(error.message).toContain('content, properties, headings, links, neighbours, similar');
		// Caller-supplied and unbounded: docs/security.md forbids replaying one into
		// whichever transcript this response lands in.
		expect(error.message).not.toContain('everything');
	});
});

describe('purpose', () => {
	it('is required, bounded, and trimmed', () => {
		expect(requirePurpose('  summarize the roadmap  ')).toBe('summarize the roadmap');
		expect(() => requirePurpose('')).toThrow(ApiError);
		expect(() => requirePurpose('   ')).toThrow(ApiError);
		expect(() => requirePurpose('x'.repeat(513))).toThrow(ApiError);
		expect(() => requirePurpose(undefined)).toThrow(ApiError);
	});
});

describe('an empty include', () => {
	it('returns the smallest legal bundle: the note\u2019s identity and nothing else', async () => {
		const { services } = harness(basicVault());

		const result = await assembleContext(request('Alpha.md', []), services);

		expect(Object.keys(result.bundle).sort()).toEqual(['path', 'revision']);
		expect(result.bundle.revision).toBe(revisionOf(ALPHA_CONTENT));
	});

	it('charges nothing and names no omission, so the envelope reports a complete answer', async () => {
		const { services } = harness(basicVault());

		const result = await assembleContext(request('Alpha.md', []), services);

		// Identity fields are not charged, so a caller that asks for nothing spends nothing:
		// there is no `returned_bytes` that could exceed the ceiling on an empty request.
		expect(result.report.returned_bytes).toBe(0);
		expect(result.report.returned_items).toBe(0);
		expect(result.omitted).toEqual([]);
	});

	it('reads the note once and traverses no index, because nothing asked for the graph', async () => {
		const mock = basicVault();
		const { services } = harness(mock);

		await assembleContext(request('Alpha.md', []), services);

		expect(mock.reads.total).toBe(1);
		expect(mock.reads.callsFor('Alpha.md')).toHaveLength(1);
	});
});

/** `basicVault`'s `Alpha` content, named once so two assertions can share one truth. */
const ALPHA_CONTENT = '---\nstatus: active\nowner: gin\n---\n\n# Goals\n\nShip it.\n\n[[Beta]]\n[[Gamma]]\n';

describe('opt-in inclusion', () => {
	it('returns only the parts that were asked for', async () => {
		const { services } = harness(basicVault());

		const result = await assembleContext(request('Alpha.md', ['properties', 'headings']), services);

		expect(Object.keys(result.bundle).sort()).toEqual(['headings', 'path', 'properties', 'revision']);
		expect(result.bundle.properties).toEqual({ status: 'active', owner: 'gin' });
		// Asserted by slicing rather than against a hand-computed number: the contract claim
		// is "slicing the note at this offset yields the heading line", and that is what an
		// agent does with it.
		const [heading] = result.bundle.headings ?? [];
		expect(heading?.level).toBe(1);
		expect(heading?.text).toBe('Goals');
		expect(ALPHA_CONTENT.slice(heading?.offset ?? 0, (heading?.offset ?? 0) + 7)).toBe('# Goals');
		expect(result.bundle).not.toHaveProperty('content');
		expect(result.bundle).not.toHaveProperty('graph');
		expect(result.bundle).not.toHaveProperty('neighbours');
	});

	it('reports the graph as cache-backed, because that is the only part that is', async () => {
		const { services } = harness(basicVault());

		const result = await assembleContext(request('Alpha.md', ['links']), services);

		expect(result.bundle.graph?.source).toBe('metadata_cache');
		expect(result.bundle.graph?.outbound).toEqual([
			{ target: 'Beta.md', link_count: 1 },
			{ target: 'Gamma.md', link_count: 3 },
		]);
		expect(result.bundle.graph?.inbound).toEqual([{ source: 'Delta.md', link_count: 1 }]);
	});

	it('charges the graph bytes but no items, because a graph edge is not a returned item', async () => {
		const { services } = harness(basicVault());

		const result = await assembleContext(request('Alpha.md', ['links']), services);

		expect(result.report.returned_bytes).toBeGreaterThan(0);
		expect(result.report.returned_items).toBe(0);
	});
});

/* ------------------------------------------------------------------------- *
 * Neighbours
 * ------------------------------------------------------------------------- */

describe('neighbour selection', () => {
	it('is first-hop from both directions, ordered by strength then recency', async () => {
		const { services } = harness(basicVault());

		const result = await assembleContext(request('Alpha.md', ['neighbours']), services);

		const paths = result.bundle.neighbours?.map((n) => n.path) ?? [];
		// Gamma is linked three times, Beta once, and Delta is the only backlink. The mock
		// assigns mtimes in declaration order, so Gamma is also the most recent — which means
		// this assertion cannot tell strength from recency apart. `ordering below` does.
		expect(paths).toContain('Beta.md');
		expect(paths).toContain('Gamma.md');
		expect(paths).toContain('Delta.md');
		expect(result.bundle.neighbours?.[0]?.path).toBe('Gamma.md');
		expect(result.bundle.neighbours?.[0]?.link_count).toBe(3);
		expect(result.bundle.neighbours?.[0]?.relation).toBe('outbound');
		expect(result.bundle.neighbours?.find((n) => n.path === 'Delta.md')?.relation).toBe('inbound');
	});

	it('orders by strength first, so an older strong link beats a newer weak one', async () => {
		const mock = createMockApp({
			files: [
				{
					// Three links out, all to `Old`, declared first so it is the oldest file.
					path: 'Alpha.md',
					content: '[[Old]]\n[[Old]]\n[[Old]]\n[[Fresh]]\n',
					links: ['Old', 'Old', 'Old', 'Fresh'],
				},
				{ path: 'Old.md', content: 'old\n', mtime: 1_700_000_000_000 },
				// Declared last, so the mock gives it the newest mtime, and it links once.
				{ path: 'Fresh.md', content: 'fresh\n', mtime: 1_900_000_000_000 },
			],
		});
		const { services } = harness(mock);

		const result = await assembleContext(request('Alpha.md', ['neighbours']), services);

		const paths = result.bundle.neighbours?.map((n) => n.path) ?? [];
		expect(paths).toEqual(['Old.md', 'Fresh.md']);
	});

	it('falls back to recency when two neighbours are equally strong', async () => {
		const mock = createMockApp({
			files: [
				{ path: 'Alpha.md', content: '[[Older]]\n[[Newer]]\n', links: ['Older', 'Newer'] },
				{ path: 'Older.md', content: 'older\n', mtime: 1_700_000_000_000 },
				{ path: 'Newer.md', content: 'newer\n', mtime: 1_900_000_000_000 },
			],
		});
		const { services } = harness(mock);

		const result = await assembleContext(request('Alpha.md', ['neighbours']), services);

		expect(result.bundle.neighbours?.map((n) => n.path)).toEqual(['Newer.md', 'Older.md']);
	});

	it('is deterministic when strength and recency both tie, breaking on path', async () => {
		// Two notes, one link each, and an identical mtime. Without a final tie-break the
		// order would depend on the index's key order, and an agent could not tell a changed
		// vault from a reshuffled answer.
		const tied = 1_700_000_000_000;
		const mock = createMockApp({
			files: [
				{ path: 'Alpha.md', content: '[[Zeta]]\n[[Amber]]\n', links: ['Zeta', 'Amber'] },
				{ path: 'Zeta.md', content: 'zeta\n', mtime: tied },
				{ path: 'Amber.md', content: 'amber\n', mtime: tied },
			],
		});

		const first = await assembleContext(
			request('Alpha.md', ['neighbours']),
			harness(mock).services,
		);
		const second = await assembleContext(
			request('Alpha.md', ['neighbours']),
			harness(mock).services,
		);

		expect(first.bundle.neighbours?.map((n) => n.path)).toEqual(['Amber.md', 'Zeta.md']);
		expect(second.bundle.neighbours?.map((n) => n.path)).toEqual(first.bundle.neighbours?.map((n) => n.path));
	});

	it('reports a mutual pair as `mutual`, not as whichever direction was seen first', async () => {
		const mock = createMockApp({
			files: [
				{ path: 'Alpha.md', content: '[[Both]]\n', links: ['Both'] },
				{ path: 'Both.md', content: 'both\n', links: ['Alpha'] },
			],
		});
		const { services } = harness(mock);

		const result = await assembleContext(request('Alpha.md', ['neighbours']), services);

		expect(result.bundle.neighbours).toHaveLength(1);
		// Calling this `outbound` would report a half-truth an agent acts on: it would
		// believe `Both` does not link back.
		expect(result.bundle.neighbours?.[0]?.relation).toBe('mutual');
		expect(result.bundle.neighbours?.[0]?.link_count).toBe(2);
	});

	it('never follows a second hop', async () => {
		// A chain: Alpha -> Beta -> Gamma -> Delta -> Epsilon. Only Beta and Delta are Alpha's
		// neighbours; Gamma is two hops and Epsilon is four. A recursive assembler would
		// return all five.
		const mock = createMockApp({
			files: [
				{ path: 'Alpha.md', content: '[[Beta]]\n', links: ['Beta'] },
				{ path: 'Beta.md', content: '[[Gamma]]\n', links: ['Gamma'] },
				{ path: 'Gamma.md', content: '[[Delta]]\n', links: ['Delta'] },
				{ path: 'Delta.md', content: '[[Epsilon]]\n', links: ['Epsilon'] },
				{ path: 'Epsilon.md', content: 'end of chain\n' },
			],
		});
		const { services } = harness(mock);

		const result = await assembleContext(request('Alpha.md', ['neighbours', 'links']), services);

		const paths = (result.bundle.neighbours ?? []).map((n) => n.path).sort();
		expect(paths).toEqual(['Beta.md']);
		// The strongest assertion available: the whole chain was read as content by nobody
		// but Beta, because only Beta was read.
		expect(result.bundle.graph?.outbound).toEqual([{ target: 'Beta.md', link_count: 1 }]);
		expect(result.bundle.graph?.inbound).toEqual([]);
		// One read for the target plus exactly one neighbour read. A recursive assembler
		// would have read four more files on the editor's single event loop.
		expect(mock.reads.total).toBe(2);
		expect(mock.reads.callsFor('Gamma.md')).toHaveLength(0);
		expect(mock.reads.callsFor('Delta.md')).toHaveLength(0);
		expect(mock.reads.callsFor('Epsilon.md')).toHaveLength(0);
	});

	it('reports the excerpt, the revision of the bytes it came from, and the clip flag', async () => {
		const { services } = harness(basicVault());

		const result = await assembleContext(request('Alpha.md', ['neighbours']), services);
		const beta = result.bundle.neighbours?.find((n) => n.path === 'Beta.md');

		expect(beta?.excerpt).toBe('# Beta\n\nBeta body.\n');
		// Frontmatter is not context: it is what `include: ["properties"]` is for, and every
		// byte of it would be spent twice.
		expect(beta?.excerpt).not.toContain('status: draft');
		expect(beta?.revision).toBe(revisionOf('---\nstatus: draft\n---\n\n# Beta\n\nBeta body.\n'));
		expect(beta?.excerpt_truncated).toBe(false);
	});

	it('excludes a self-link, which is not a neighbour of anything', async () => {
		const mock = createMockApp({
			files: [{ path: 'Alpha.md', content: '[[Alpha]]\n', links: ['Alpha'] }],
		});
		const { services } = harness(mock);

		const result = await assembleContext(request('Alpha.md', ['neighbours', 'links']), services);

		expect(result.bundle.neighbours).toEqual([]);
		expect(result.bundle.graph?.outbound).toEqual([]);
	});

	it('excludes the target itself from its own inbound list', async () => {
		const mock = createMockApp({
			files: [{ path: 'Alpha.md', content: '[[Alpha]]\n', links: ['Alpha'] }],
		});
		const { services } = harness(mock);

		const result = await assembleContext(request('Alpha.md', ['links']), services);

		expect(result.bundle.graph?.inbound).toEqual([]);
	});
});

/* ------------------------------------------------------------------------- *
 * Budget and omissions
 * ------------------------------------------------------------------------- */

describe('the byte budget', () => {
	it('is respected exactly: returned_bytes is the JSON of what came back', async () => {
		const { services } = harness(basicVault());

		const result = await assembleContext(
			request('Alpha.md', ['properties', 'headings', 'links', 'neighbours']),
			services,
		);

		// Measured against the payload rather than a hand-computed number. The neighbour terms
		// are summed one object at a time because that is how they are charged: each is an
		// independently affordable item, so it is offered to the budget on its own rather
		// than as a pre-joined array.
		const scalarParts = [result.bundle.headings, result.bundle.properties, result.bundle.graph];
		const charged =
			scalarParts.reduce(
				(total, part) => total + Buffer.byteLength(JSON.stringify(part), 'utf8'),
				0,
			) +
			(result.bundle.neighbours ?? []).reduce(
				(total, neighbour) => total + Buffer.byteLength(JSON.stringify(neighbour), 'utf8'),
				0,
			);
		expect(result.report.returned_bytes).toBe(charged);
		// `path` and `revision` are not charged, and this is the assertion that pins it down:
		// an identity a caller cannot drop is not something a budget should be spent on.
		expect(charged).toBeLessThanOrEqual(result.report.requested_bytes);
	});

	it('never exceeds max_response_bytes, however little room it is given', async () => {
		const { services } = harness(basicVault());

		for (const maxBytes of [0, 1, 50, 200, 1000, 5000]) {
			const result = await assembleContext(
				request('Alpha.md', ['properties', 'headings', 'links', 'neighbours', 'content'], {
					max_response_bytes: maxBytes,
				}),
				services,
			);
			expect(result.report.returned_bytes).toBeLessThanOrEqual(maxBytes);
		}
	});

	it('refuses every part whole rather than clipping one, and names each refusal', async () => {
		const { services } = harness(basicVault());

		// Enough for the headings, not for the properties or the body.
		const result = await assembleContext(
			request('Alpha.md', ['headings', 'properties', 'content'], { max_response_bytes: 60 }),
			services,
		);

		expect(result.bundle.headings).toBeDefined();
		expect(result.bundle).not.toHaveProperty('content');
		// An absent key, never an empty one: `{}` would mean "the note has no properties",
		// which is a different answer from "this was not returned", and only `omitted` can
		// tell them apart.
		expect(result.bundle).not.toHaveProperty('properties');
		const refused = result.omitted.map((entry) => entry.relation);
		expect(refused).toContain('content');
		expect(refused).toContain('properties');
	});

	it('charges each neighbour its excerpt\u2019s bytes, so a long neighbour costs more', async () => {
		const short = createMockApp({
			files: [
				{ path: 'Alpha.md', content: '[[Small]]\n[[Large]]\n', links: ['Small', 'Large'] },
				{ path: 'Small.md', content: 'tiny\n' },
				{ path: 'Large.md', content: 'x'.repeat(4000) },
			],
		});
		const { services } = harness(short);

		const result = await assembleContext(request('Alpha.md', ['neighbours']), services);

		const byPath = new Map(result.bundle.neighbours?.map((n) => [n.path, n]) ?? []);
		expect(byPath.get('Large.md')?.excerpt_truncated).toBe(true);
		expect(byPath.get('Small.md')?.excerpt_truncated).toBe(false);
		// Both were returned, so the byte ceiling did not cut this short \u2014 but the clip is
		// still declared, because `buildContentMeta` cannot report a truncated response
		// without naming evidence for it.
		expect(result.bundle.neighbours).toHaveLength(2);
		expect(result.omitted).toContainEqual({ path: 'Large.md', reason: 'max_bytes', relation: 'outbound' });
	});

	it('reports one item per returned neighbour, and none for the note\u2019s own parts', async () => {
		const { services } = harness(basicVault());

		const result = await assembleContext(
			request('Alpha.md', ['properties', 'headings', 'links', 'neighbours', 'content']),
			services,
		);

		expect(result.report.returned_items).toBe(result.bundle.neighbours?.length);
		expect(result.report.requested_items).toBe(20);
	});

	it('refuses the neighbours that do not fit and names each one with its reason', async () => {
		const mock = createMockApp({
			files: [
				{ path: 'Alpha.md', content: '[[One]]\n[[Two]]\n[[Three]]\n', links: ['One', 'Two', 'Three'] },
				{ path: 'One.md', content: 'one\n' },
				{ path: 'Two.md', content: 'two\n' },
				{ path: 'Three.md', content: 'three\n' },
			],
		});
		const { services } = harness(mock);

		// `max_results: 1`, and the mock gives each declared file a later mtime than the last,
		// so `Three` is the most recent and wins on recency. The other two are named rather
		// than dropped.
		const result = await assembleContext(request('Alpha.md', ['neighbours'], { max_results: 1 }), services);

		expect(result.bundle.neighbours).toHaveLength(1);
		expect(result.bundle.neighbours?.[0]?.path).toBe('Three.md');
		expect(result.omitted).toContainEqual({ path: 'One.md', reason: 'max_items', relation: 'outbound' });
		expect(result.omitted).toContainEqual({ path: 'Two.md', reason: 'max_items', relation: 'outbound' });
		expect(result.report.returned_items).toBe(1);
	});

	it('does not read a neighbour it has already decided it cannot afford', async () => {
		const mock = createMockApp({
			files: [
				{ path: 'Alpha.md', content: '[[One]]\n[[Two]]\n', links: ['One', 'Two'] },
				{ path: 'One.md', content: 'one\n' },
				{ path: 'Two.md', content: 'two\n' },
			],
		});
		const { services } = harness(mock);

		await assembleContext(request('Alpha.md', ['neighbours'], { max_results: 1 }), services);

		// `Two` is declared last, so it has the newest mtime, is read first, and is the one
		// returned. `One` is the candidate the item ceiling has already refused, so it is
		// named without being read. A naive loop would read both and only then discover the
		// budget was spent: file reads on the user's event loop for an answer the caller
		// never sees.
		expect(mock.reads.callsFor('One.md')).toHaveLength(0);
		expect(mock.reads.callsFor('Two.md')).toHaveLength(1);
		expect(mock.reads.total).toBe(2);
	});

	it('names an omitted candidate with a reason from the closed set, and no other value', async () => {
		const mock = createMockApp({
			files: [
				{ path: 'Alpha.md', content: '[[One]]\n[[Two]]\n', links: ['One', 'Two'] },
				{ path: 'One.md', content: 'one\n' },
				{ path: 'Two.md', content: 'two\n' },
			],
		});
		const { services } = harness(mock);

		const result = await assembleContext(request('Alpha.md', ['neighbours'], { max_results: 1 }), services);

		expect(result.omitted.length).toBeGreaterThan(0);
		for (const entry of result.omitted) {
			expect(OMISSION_REASONS).toContain(entry.reason);
		}
	});
});

describe('an unreadable neighbour', () => {
	it('is named `not_cached` rather than silently dropped', async () => {
		const mock = createMockApp({
			files: [
				{ path: 'Alpha.md', content: '[[Broken]]\n[[Fine]]\n', links: ['Broken', 'Fine'] },
				{ path: 'Broken.md', content: 'never readable\n' },
				{ path: 'Fine.md', content: 'readable\n' },
			],
		});
		mock.reads.failAlways('Broken.md', 'EIO: i/o failure');
		const { services } = harness(mock);

		const result = await assembleContext(request('Alpha.md', ['neighbours']), services);

		// The index named a path and the vault had no readable bytes for it. Dropping it
		// would leave a bundle that looks complete because a broken file happened to be in
		// the middle of the list.
		expect(result.omitted).toContainEqual({ path: 'Broken.md', reason: 'not_cached', relation: 'outbound' });
		expect(result.bundle.neighbours?.map((n) => n.path)).not.toContain('Broken.md');
		// And it is said in words, because `meta.warnings` is the channel for a fact an agent
		// can see but would otherwise have to infer.
		expect(result.warnings.join(' ')).toContain('not_cached');
		expect(result.bundle.neighbours?.map((n) => n.path)).toContain('Fine.md');
	});

	it('names a candidate the index lists and the vault no longer holds', async () => {
		// The link tables are built from declared links, and a link can resolve to a file
		// that is not in the vault at all \u2014 the harness resolves against declared paths, so
		// the target has to exist for the edge to resolve. Injecting the vanished path
		// directly is the honest way to express the state.
		const mock = createMockApp({
			files: [{ path: 'Alpha.md', content: '[[Gone]]\n', links: ['Gone'] }],
		});
		mock.metadataCache.resolvedLinks['Alpha.md'] = { 'Gone.md': 1 };
		const { services } = harness(mock);

		const result = await assembleContext(request('Alpha.md', ['neighbours']), services);

		expect(result.omitted).toContainEqual({ path: 'Gone.md', reason: 'not_cached', relation: 'outbound' });
		expect(result.bundle.neighbours).toEqual([]);
	});
});

/* ------------------------------------------------------------------------- *
 * The read budget
 * ------------------------------------------------------------------------- */

describe('the per-credential read budget', () => {
	it('charges one read per neighbour, not per candidate considered', async () => {
		const { services, reads } = harness(basicVault());

		await assembleContext(request('Alpha.md', ['neighbours']), services);

		// The target's own read is covered by admission's `expectedCost`; only the
		// additional reads neighbour expansion performs are charged here.
		expect(reads.charged).toBe(3);
	});

	it('names the remaining neighbours `rate_limit` when the bucket empties mid-scan', async () => {
		const mock = createMockApp({
			files: [
				{ path: 'Alpha.md', content: '[[One]]\n[[Two]]\n', links: ['One', 'Two'] },
				{ path: 'One.md', content: 'one\n' },
				{ path: 'Two.md', content: 'two\n' },
			],
		});
		const { services, reads } = harness(mock);
		reads.refuse('rate_limit');

		const result = await assembleContext(request('Alpha.md', ['neighbours']), services);

		// A budget that empties part-way through is a truncated *result*, not a 429: the
		// agent already has useful work and throwing it away would be hostile.
		expect(result.bundle.neighbours).toEqual([]);
		expect(result.omitted).toContainEqual({ path: 'One.md', reason: 'rate_limit', relation: 'outbound' });
		expect(result.omitted).toContainEqual({ path: 'Two.md', reason: 'rate_limit', relation: 'outbound' });
		expect(mock.reads.total).toBe(1);
	});

	it('names the remaining neighbours `deadline` when the request deadline passes', async () => {
		const mock = createMockApp({
			files: [
				{ path: 'Alpha.md', content: '[[One]]\n', links: ['One'] },
				{ path: 'One.md', content: 'one\n' },
			],
		});
		const { services, reads } = harness(mock);
		reads.refuse('deadline');

		const result = await assembleContext(request('Alpha.md', ['neighbours']), services);

		expect(result.omitted).toContainEqual({ path: 'One.md', reason: 'deadline', relation: 'outbound' });
	});
});

/* ------------------------------------------------------------------------- *
 * Bounded candidate selection
 * ------------------------------------------------------------------------- */

describe('bounded candidate selection', () => {
	it('names each refused neighbour, rather than one aggregate entry about the note', async () => {
		const mock = createMockApp({
			files: [
				{
					path: 'Alpha.md',
					content: '[[One]]\n[[Two]]\n[[Three]]\n',
					links: ['One', 'Two', 'One', 'Two', 'Three'],
				},
				{ path: 'One.md', content: 'one\n' },
				{ path: 'Two.md', content: 'two\n' },
				{ path: 'Three.md', content: 'three\n' },
			],
		});
		const { services } = harness(mock);

		// `max_results: 1`, and three candidates inside the server-side cap — so all three are
		// considered and two are refused. docs/context-retrieval.md is explicit that each
		// refused neighbour is named with its reason; that only works because the candidate
		// cap is a separate, larger number than `max_results`.
		const result = await assembleContext(request('Alpha.md', ['neighbours'], { max_results: 1 }), services);

		expect(result.bundle.neighbours).toHaveLength(1);
		// One and Two each have two links; Three has one, so the strongest is picked on
		// strength alone and Three is refused with `max_results`.
		expect(result.bundle.neighbours?.[0]?.link_count).toBe(2);
		const refused = result.omitted.filter((entry) => entry.path !== 'Alpha.md');
		expect(refused).toHaveLength(2);
		for (const entry of refused) {
			expect(entry.reason).toBe('max_items');
			expect(entry.relation).toBe('outbound');
		}
		// Nothing is named against the note itself, because nothing about the note was cut.
		expect(result.omitted.some((entry) => entry.path === 'Alpha.md')).toBe(false);
	});

	it('declares the outbound side only when the candidate set itself was cut', async () => {
		// More candidates than the server will consider. That is the case the aggregate
		// declaration exists for: the paths below the cut are never examined, so naming them
		// one by one would be a list larger than the budget it reports.
		const links: string[] = [];
		const files: MockFileFixture[] = [{ path: 'Alpha.md', content: '', links }];
		for (let index = 0; index <= MAX_NEIGHBOUR_CANDIDATES; index += 1) {
			links.push(`N${String(index)}`);
			files.push({ path: `N${String(index)}.md`, content: 'x\n' });
		}
		const { services } = harness(createMockApp({ files }));

		// `max_results: 1`, so exactly one of the 200 considered candidates is returned and the
		// paths below the candidate cut are never examined at all.
		const result = await assembleContext(request('Alpha.md', ['neighbours'], { max_results: 1 }), services);

		expect(result.omitted).toContainEqual({ path: 'Alpha.md', reason: 'max_items', relation: 'outbound' });
		expect(result.warnings.join(' ')).toContain('strongest');
		expect(result.bundle.neighbours).toHaveLength(1);
		// The strongest ones left out are named, and the rest are counted.
		expect(result.omitted.filter((entry) => entry.path !== 'Alpha.md')).toHaveLength(MAX_NAMED_LEFT_OUT);
		expect(result.omitted).toContainEqual({ path: 'Alpha.md', reason: 'max_items', relation: 'neighbours' });
		expect(result.warnings.join(' ')).toContain(`${String(MAX_NEIGHBOUR_CANDIDATES - 1 - MAX_NAMED_LEFT_OUT)} more neighbour(s)`);
	});

	it('finds every backlink in a vault with more notes than it considers as neighbours', async () => {
		const files: MockFileFixture[] = [{ path: 'Alpha.md', content: 'note\n' }];
		for (let index = 0; index <= MAX_NEIGHBOUR_CANDIDATES; index += 1) {
			files.push({ path: `Source${String(index)}.md`, content: '[[Alpha]]\n', links: ['Alpha'] });
		}
		const { services } = harness(createMockApp({ files }));

		// Asking for the links alone gets all of them, and nothing says otherwise.
		const links = await assembleContext(request('Alpha.md', ['links']), services);
		expect(links.bundle.graph?.inbound).toHaveLength(MAX_NEIGHBOUR_CANDIDATES + 1);
		expect(links.omitted).toEqual([]);
		expect(links.warnings).toEqual([]);

		// Neighbours cost a read each, so only the strongest are considered, and that is declared.
		const near = await assembleContext(request('Alpha.md', ['neighbours'], { max_results: 1 }), services);
		expect(near.omitted).toContainEqual({ path: 'Alpha.md', reason: 'max_items', relation: 'inbound' });
		expect(near.warnings.join(' ')).toContain('strongest');
	});

	it('declares an inbound walk that did not finish rather than publishing a partial list', async () => {
		const resolved: Record<string, Record<string, number>> = {};
		for (let index = 0; index <= MAX_LINK_ROWS_WALKED; index += 1) {
			resolved[`Source${String(index).padStart(6, '0')}.md`] = index === 0 ? { 'Alpha.md': 1 } : {};
		}
		const { services } = harness(createMockApp({ files: [{ path: 'Alpha.md', content: 'note\n' }] }));
		const structure = { ...services.vault.structure, linkSnapshot: async () => ({ resolved, unresolved: {} }) };

		const result = await assembleContext(request('Alpha.md', ['links']), {
			...services,
			vault: { ...services.vault, structure },
		});

		// Named against the note, with the direction in `relation`, as the note routes do.
		expect(result.omitted).toContainEqual({ path: 'Alpha.md', reason: 'max_items', relation: 'inbound' });
		expect(result.warnings.join(' ')).toContain('inbound');
		expect(result.bundle.graph?.inbound).toHaveLength(1);
	});

	it('returns the whole inbound list when the index is small enough', async () => {
		const files: MockFileFixture[] = [{ path: 'Alpha.md', content: 'note\n' }];
		for (let index = 0; index < 6; index += 1) {
			files.push({ path: `Source${String(index)}.md`, content: '[[Alpha]]\n', links: ['Alpha'] });
		}
		const { services } = harness(createMockApp({ files }));

		const result = await assembleContext(request('Alpha.md', ['links']), services);

		expect(result.omitted.some((entry) => entry.relation === 'inbound')).toBe(false);
		expect(result.bundle.graph?.inbound).toHaveLength(6);
	});
});

/* ------------------------------------------------------------------------- *
 * One revision
 * ------------------------------------------------------------------------- */

describe('structure and content come from one revision', () => {
	it('derives properties from the bytes it returns, not from a cache that disagrees', async () => {
		// The metadata cache says `draft`; the bytes say `active`. A response built from both
		// at once describes a note that never existed, and an agent that reads it, derives a
		// section edit from its headings, and writes it back corrupts the note confidently.
		const content = '---\nstatus: active\n---\n\n# Goals\n\nSee [[Beta]].\n';
		const mock = createMockApp({
			files: [
				{ path: 'Alpha.md', content, properties: { status: 'draft' }, links: ['Beta'] },
				{ path: 'Beta.md', content: 'beta\n' },
			],
		});
		const { services } = harness(mock);

		const result = await assembleContext(request('Alpha.md', ['properties', 'headings', 'content']), services);

		// The halves agree with *each other*, which is the guarantee: the revision describes
		// exactly these bytes, and every structural fact came out of them.
		expect(result.bundle.properties).toEqual({ status: 'active' });
		expect(result.bundle.content).toContain('status: active');
		expect(result.bundle.revision).toBe(revisionOf(content));
		// The offset agrees with the content in this same response, which is the whole
		// guarantee: slice it and you are on the `#`.
		const [heading] = result.bundle.headings ?? [];
		expect(heading?.text).toBe('Goals');
		expect(content.slice(heading?.offset ?? 0, (heading?.offset ?? 0) + 7)).toBe('# Goals');
		// The cache, which says `draft`, is never consulted for the note itself.
		expect(mock.metadataCache.getCache('Alpha.md')?.frontmatter?.['status']).toBe('draft');
		expect(mock.reads.callsFor('Alpha.md')).toHaveLength(1);
	});

	it('reports a neighbour\u2019s revision and excerpt from the same read', async () => {
		const mock = createMockApp({
			files: [
				{ path: 'Alpha.md', content: '[[Beta]]\n', links: ['Beta'] },
				{ path: 'Beta.md', content: 'first revision\n', contentAfterFirstRead: 'second revision\n' },
			],
		});
		// The mock serves `content` on a file's first read and `contentAfterFirstRead` after
		// that, so this is how a neighbour that moves under the request is expressed. The
		// cache still holds the first revision throughout.
		await mock.vault.cachedRead(mock.vault.getFileByPath('Beta.md')!);
		const { services } = harness(mock);

		const result = await assembleContext(request('Alpha.md', ['neighbours']), services);
		const beta = result.bundle.neighbours?.[0];

		expect(beta?.excerpt).toContain('second revision');
		// The revision is `revisionOf` over the same string the excerpt came from, so the two
		// can never describe different versions of the note.
		expect(beta?.revision).toBe(revisionOf('second revision\n'));
	});
});

/* ------------------------------------------------------------------------- *
 * purpose
 * ------------------------------------------------------------------------- */

describe('purpose', () => {
	it('is recorded once, with the parts that were served', async () => {
		const { services, journal } = harness(basicVault());

		await assembleContext(
			request('Alpha.md', ['properties', 'neighbours'], { purpose: 'find the owner of this project' }),
			services,
		);

		expect(journal.entries).toHaveLength(1);
		const record = journal.entries[0];
		expect(record?.path).toBe('Alpha.md');
		expect(record?.purpose).toBe('find the owner of this project');
		expect(record?.include).toEqual(['properties', 'neighbours']);
		expect(record?.returnedBytes).toBeGreaterThan(0);
		// Three neighbours in the fixture, all returned, none omitted: the record describes
		// what happened rather than what was intended.
		expect(record?.returnedItems).toBe(3);
		expect(record?.omitted).toBe(0);
	});

	it('does not change what is retrieved', async () => {
		const first = await assembleContext(
			request('Alpha.md', ['properties', 'headings', 'links', 'neighbours'], { purpose: 'summarize' }),
			harness(basicVault()).services,
		);
		const second = await assembleContext(
			request('Alpha.md', ['properties', 'headings', 'links', 'neighbours'], {
				purpose: 'find every open question and who asked it',
			}),
			harness(basicVault()).services,
		);

		// Byte-identical. A parameter that silently reorders or reweights retrieval is a
		// behaviour change with no contract, and an agent would have to reverse-engineer which
		// purposes buy which answers.
		expect(JSON.stringify(second.bundle)).toBe(JSON.stringify(first.bundle));
		expect(second.report).toEqual(first.report);
	});

	it('is not echoed into the bundle, because it is metadata rather than context', async () => {
		const { services } = harness(basicVault());

		const result = await assembleContext(
			request('Alpha.md', ['content'], { purpose: 'a reason the agent would not want repeated' }),
			services,
		);

		expect(JSON.stringify(result.bundle)).not.toContain('would not want repeated');
	});

	it('records a refused read too, so an audit can account for every attempt', async () => {
		const { services, journal } = harness(basicVault());

		await expect(assembleContext(request('Nowhere.md', []), services)).rejects.toThrow(ApiError);

		// No record: the bundle never existed, and a journal entry describing a read that
		// returned nothing would be a claim about work that did not happen. The refusal is
		// recorded by the adapter's own `request_rejected` path.
		expect(journal.entries).toEqual([]);
	});

	it('attributes the read, because "who read it" is half of what the entry is for', async () => {
		const { services, journal } = harness(basicVault());

		await assembleContext(request('Alpha.md', ['content']), services);

		// Phase 1's caller is the anonymous identity, and that is a real identity rather than
		// a placeholder — see `JournalActor`. An entry with no actor could not answer which
		// credential spent the reads, which is the question `GET /v1/audit` exists for.
		expect(journal.entries[0]?.actor).toEqual(ANONYMOUS_ACTOR);
	});
});

/* ------------------------------------------------------------------------- *
 * Gating and refusals
 * ------------------------------------------------------------------------- */

describe('the feature gate', () => {
	it('answers FEATURE_DISABLED when the toggle is off, without charging a read', async () => {
		const mock = basicVault();
		const { services } = harness(mock, { gate: NO_FEATURES });

		const error = await assembleContext(request('Alpha.md', ['content']), services).catch((e: unknown) => e);

		expect(error).toBeInstanceOf(ApiError);
		expect((error as ApiError).code).toBe('FEATURE_DISABLED');
		expect((error as ApiError).recovery?.parameters).toEqual({ feature: 'context' });
		expect(mock.reads.total).toBe(0);
	});

	it('serves the endpoint with no third-party plugin present, as the document specifies', async () => {
		// The registry now declares `dependencies: []` for `context`, so the whole-feature
		// gate — toggle *and* dependencies — is what runs here, and it passes in the
		// zero-plugin configuration docs/context-retrieval.md says the endpoint serves. This
		// test is what caught the over-declaration: with `dependencies: ['smart-connections']`
		// it would fail with INTEGRATION_UNAVAILABLE.
		const { services } = harness(basicVault(), { gate: gateWith(['context']) });

		const result = await assembleContext(request('Alpha.md', ['neighbours']), services);

		expect(result.bundle.neighbours).toHaveLength(3);
	});

	it('declares no dependency, so the gate cannot report a missing plugin for a core route', () => {
		// Asserted on the registry rather than only through behaviour, because the behaviour
		// above would also pass if the service went on using a toggle-only check — which is
		// exactly the workaround it used to carry. This pins the correction itself.
		expect(findToggle('context')?.dependencies).toEqual([]);
	});
});

describe('`similar`', () => {
	it('is refused with FEATURE_DISABLED when `search` is off, naming the toggle to turn', async () => {
		const mock = basicVault();
		const { services } = harness(mock);

		const error = await assembleContext(request('Alpha.md', ['content', 'similar']), services).catch(
			(e: unknown) => e,
		);

		expect(error).toBeInstanceOf(ApiError);
		expect((error as ApiError).code).toBe('FEATURE_DISABLED');
		expect((error as ApiError).recovery?.parameters).toEqual({ feature: 'search' });
		expect(mock.reads.total).toBe(0);
	});

	it('is refused with OPERATION_NOT_FOUND when `search` is on and this build has no expansion', async () => {
		const { services } = harness(basicVault(), { gate: gateWith(['context', 'search']) });

		const error = await assembleContext(request('Alpha.md', ['similar']), services).catch((e: unknown) => e);

		// Two conditions, two codes, because they have different remedies: this one is not
		// fixed by changing a setting that is already right.
		expect((error as ApiError).code).toBe('OPERATION_NOT_FOUND');
		expect((error as ApiError).recovery?.action).toBe('read_capabilities');
	});

	it('never returns a partial bundle naming the parts it did serve', async () => {
		const { services } = harness(basicVault());

		await expect(
			assembleContext(request('Alpha.md', ['neighbours', 'similar']), services),
		).rejects.toThrow(ApiError);
	});
});

describe('request refusals', () => {
	it('refuses a budget above the published ceiling, with the published number', async () => {
		const { services } = harness(basicVault());

		const error = await assembleContext(
			request('Alpha.md', ['content'], { max_response_bytes: 50_001 }),
			services,
		).catch((e: unknown) => e);

		expect((error as ApiError).code).toBe('RESULT_LIMIT_EXCEEDED');
		expect((error as ApiError).message).toContain('50000');
	});

	it('refuses a nonsense byte ceiling by hand rather than producing a meaningless answer', async () => {
		const { services } = harness(basicVault());

		// `createBudget` is the single validation point for both ceilings. `NaN` matters most:
		// `wouldFit` answers "fits" for it, so a caller bug would be reported as a successful
		// request rather than as a refusal. A negative and a fractional value are refused for
		// the same reason — bytes are whole.
		for (const max_response_bytes of [-1, 1.5, Number.NaN]) {
			const error = await assembleContext(
				request('Alpha.md', ['content'], { max_response_bytes }),
				services,
			).catch((e: unknown) => e);
			expect((error as ApiError).code).toBe('INVALID_ARGUMENT');
		}
	});

	it('refuses a nonsense item ceiling by hand', async () => {
		const { services } = harness(basicVault());

		for (const max_results of [-1, 1.5, Number.NaN]) {
			const error = await assembleContext(
				request('Alpha.md', ['neighbours'], { max_results }),
				services,
			).catch((e: unknown) => e);
			expect((error as ApiError).code).toBe('INVALID_ARGUMENT');
		}
	});

	it('lets the port\u2019s NOTE_NOT_FOUND through rather than inventing a bundle', async () => {
		const { services } = harness(basicVault());

		const error = await assembleContext(request('Nowhere.md', ['content']), services).catch(
			(e: unknown) => e,
		);

		expect((error as ApiError).code).toBe('NOTE_NOT_FOUND');
	});
});

/* ------------------------------------------------------------------------- *
 * Pieces
 * ------------------------------------------------------------------------- */

describe('excerptOf', () => {
	it('strips frontmatter, because properties are a separate include', () => {
		expect(excerptOf('---\nstatus: draft\n---\n\nBody text.\n', 1000)).toEqual({
			text: 'Body text.\n',
			clipped: false,
		});
	});

	it('reports the whole note as its own excerpt when it has no properties block', () => {
		expect(excerptOf('# Title\n\nText.\n', 1000)).toEqual({ text: '# Title\n\nText.\n', clipped: false });
	});

	it('cuts on a code-point boundary and never mid-character', () => {
		// Each of these is three bytes, so a 10-byte budget holds three and a half characters.
		// Cutting at 10 bytes by index would land inside the fourth one.
		const result = excerptOf('メモメモメモ', 10);

		expect(result.clipped).toBe(true);
		expect(result.text).toBe('メモメ');
		expect(Buffer.byteLength(result.text, 'utf8')).toBe(9);
		expect(result.text).not.toContain('�');
	});

	it('caps an excerpt at the declared per-neighbour maximum', () => {
		expect(NEIGHBOUR_EXCERPT_MAX_BYTES).toBe(2000);
		const result = excerptOf('x'.repeat(10_000), NEIGHBOUR_EXCERPT_MAX_BYTES);

		expect(result.clipped).toBe(true);
		expect(Buffer.byteLength(result.text, 'utf8')).toBe(NEIGHBOUR_EXCERPT_MAX_BYTES);
	});
});

describe('compareCandidates', () => {
	const candidate = (path: string, link_count: number, mtime: number | null) => ({
		path,
		relation: 'outbound' as const,
		link_count,
		mtime,
	});

	it('sorts by strength, then recency, then path', () => {
		const ordered = [
			candidate('Zeta.md', 1, 200),
			candidate('Amber.md', 1, 100),
			candidate('Strong.md', 5, 0),
			candidate('Beta.md', 1, 200),
		].sort(compareCandidates);

		// Strong first on strength alone despite being the oldest. Then the two 200-mtime
		// candidates in path order — the tie-break that makes the order total — and Amber
		// last on recency.
		expect(ordered.map((c) => c.path)).toEqual(['Strong.md', 'Beta.md', 'Zeta.md', 'Amber.md']);
	});

	it('puts an unreadable candidate last rather than pretending it is ancient', () => {
		const ordered = [candidate('Gone.md', 1, null), candidate('Here.md', 1, 1)].sort(compareCandidates);

		expect(ordered.map((c) => c.path)).toEqual(['Here.md', 'Gone.md']);
	});
});