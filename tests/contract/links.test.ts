/**
 * `GET /v1/note/links?path=&direction=` — one note's place in the graph, and every way it can be
 * partial.
 *
 * ## The load-bearing case in this file
 *
 * "The bytes decide what this note links to": a fixture whose **cached** links name a note the body
 * never mentions. `outbound` must be the body's links and nothing else. A route that reached for
 * `getStructure` would report the cached extra, and it would report it *confidently* — the response
 * would look complete, and an agent would follow a link the note does not contain.
 *
 * The counterpart is `inbound`, which **must** come from the cache and is declared as doing so. So
 * this file also asserts the boundary: cache-derived for backlinks, bytes-derived for what this note
 * points at. One route, two provenances, neither pretending to be the other.
 *
 * ## The four cases docs/internal/testing.md cannot ask for
 *
 * | Property | Case |
 * | --- | --- |
 * | A direction that costs nothing must cost nothing | "`direction=out` never touches the link index" |
 * | A truncated graph must say so | "reports a walk that did not finish as null" |
 * | Resolution is relative to the note the link is in | "resolves the same spelling to different notes in different folders" |
 * | A typo is not a link | "reports no link for an unclosed bracket" |
 *
 * ## The spy ports
 *
 * `fixtures.ts` projects the mock vault onto core's ports and, in doing so, hard-codes
 * `getFirstLinkpathDest(linkpath, '')` — it drops the source path, because the harness's resolver
 * accepts and ignores it (see `tests/mocks/obsidian.ts`, "A test that depends on that distinction
 * needs a fixture rule this harness does not have"). That is honest for what the harness models and
 * it makes two of these tests impossible through the shared fixture, so `spyingPorts` below builds
 * the ports over the same mock with a resolver that *is* source-relative and records what it was
 * asked.
 *
 * It is a spy rather than a second copy of the shared projection on purpose: the property under test
 * is which port method the route calls and with which arguments, and a projection that agreed with
 * the shared one by construction could not answer that.
 */

import { describe, expect, it } from 'vitest';

import { MAX_BYTES_PER_RESPONSE } from '../../src/core/limits.js';
import { NO_DEPENDENCIES } from '../../src/core/dependencies.js';
import { SCOPES } from '../../src/core/auth/scopes.js';
import { linkSnapshot, type VaultFile, type VaultPorts } from '../../src/core/vault/ports.js';
import { createApp, type AppServices } from '../../src/adapters/http/app.js';
import { ANONYMOUS_CALLER, type CallerIdentity } from '../../src/adapters/http/middleware.js';
import { createMockApp, type MockApp, type MockFile } from '../mocks/obsidian.js';
import {
	appWithMockVault,
	defaultSearchRuntime,
	fixedEnvironment,
	TRANSPORT_ON,
	readFailure,
	readSuccess, readSuccessWithSize } from './fixtures.js';
import { ChangeJournal } from '../../src/core/journal.js';

/* ------------------------------------------------------------------------- *
 * Fixtures
 * ------------------------------------------------------------------------- */

const ROADMAP = 'Projects/Roadmap.md';
const RESEARCH = 'Projects/Research.md';

/** The body under test: two links, one of which resolves and one of which does not. */
const ROADMAP_CONTENT = [
	'# Goals',
	'',
	'See [[Projects/Research]] and [[Projects/Research]] again, plus [[Missing Note]].',
	'Broken [[Projects/Typo',
	'```',
	'[[Fenced Link]]',
	'```',
	'',
].join('\n');

/**
 * A small vault with a graph.
 *
 * `Index.md` and `Projects/Research.md` both link to the roadmap, so its inbound answer is two rows
 * with real counts rather than a zero that would pass whatever the route computed.
 *
 * **The roadmap's cached `links` name `Index`, which its body never writes.** That is the
 * disagreement the load-bearing test above depends on: the body links `Projects/Research` twice and
 * `Missing Note` once, and the cache claims a third link to `Index.md`.
 */
function vault() {
	return {
		files: [
			{ path: 'Index.md', content: 'Start at [[Projects/Roadmap]].', links: ['Projects/Roadmap'] },
			{
				path: ROADMAP,
				content: ROADMAP_CONTENT,
				// The cache is stale and wrong about the body: `Index` is not in the content.
				links: ['Projects/Research', 'Missing Note', 'Index'],
			},
			{ path: RESEARCH, content: '# Research\n\nBack to [[Projects/Roadmap]].', links: ['Projects/Roadmap'] },
		],
	};
}

/** The body as these tests read it. Every part is optional, because every part can be absent. */
interface LinksBody {
	readonly path: string;
	readonly direction: string;
	readonly outbound?: readonly {
		readonly target: string;
		readonly link_count: number;
		readonly resolved: boolean;
	}[];
	readonly inbound?: readonly { readonly source: string; readonly link_count: number }[] | null;
	readonly unresolved?: readonly { readonly linktext: string; readonly from: string }[];
}

const ask = (path: string, query = ''): string =>
	`/v1/note/links?path=${encodeURIComponent(path)}${query}`;

/* ------------------------------------------------------------------------- *
 * Spy ports over the same mock
 * ------------------------------------------------------------------------- */

/**
 * What the spy observed, so a test can assert which port method ran, and with what.
 *
 * The array is mutable because the ports push into it; nothing about a test reading it requires
 * the element type to be frozen.
 */
interface SpyLedger {
	readonly resolutions: { linkpath: string; sourcePath: string }[];
	linkSnapshots: number;
}

/** Project a harness file onto core's structural type, as `fixtures.ts` does. */
function vaultFileOf(file: MockFile): VaultFile {
	return {
		path: file.path,
		name: file.name,
		basename: file.basename,
		extension: file.extension,
		mtime: file.stat.mtime,
		size: file.stat.size,
		parent:
			file.parent === null
				? null
				: {
						path: file.parent.path,
						name: file.parent.name,
						parentPath: file.parent.parent === null ? null : file.parent.parent.path,
					},
	};
}

/**
 * The same read ports as the shared fixture, with a **source-relative** resolver that records its
 * arguments.
 *
 * Resolution order: the exact path (with or without `.md`), then the note's own folder, then the
 * vault root, then a unique basename. That is a plausible reading of Obsidian's relative resolution
 * and it is enough to make the distinction this file needs observable. It is the *test's* rule, not
 * a claim about Obsidian — which is exactly what the shared fixture's comment says the harness
 * cannot express.
 */
function spyingPorts(mock: MockApp, ledger: SpyLedger): VaultPorts {
	const paths = mock.vault.getMarkdownFiles().map((file) => file.path);

	const resolveTarget = (linktext: string, sourcePath: string): MockFile | null => {
		const withExtension = linktext.endsWith('.md') ? linktext : `${linktext}.md`;
		const exact = paths.find((path) => path === linktext || path === withExtension);
		if (exact !== undefined) {
			return mock.vault.getFileByPath(exact);
		}

		const folder = sourcePath.split('/').slice(0, -1);
		const beside = [...folder, linktext].join('/');
		for (const candidate of [beside, `${beside}.md`, [...folder, withExtension].join('/')]) {
			if (paths.includes(candidate)) {
				return mock.vault.getFileByPath(candidate);
			}
		}
		if (paths.includes(withExtension)) {
			return mock.vault.getFileByPath(withExtension);
		}

		const wanted = withExtension.split('/').pop();
		const byBasename = paths.filter((path) => path.split('/').pop() === wanted);
		return byBasename.length === 1 ? mock.vault.getFileByPath(byBasename[0] ?? '') : null;
	};

	return {
		files: {
			getFile: (path) => {
				const file = mock.vault.getFileByPath(path);
				return Promise.resolve(file === null ? null : vaultFileOf(file));
			},
			listMarkdownFiles: () => Promise.resolve(mock.vault.getMarkdownFiles().map(vaultFileOf)),
			read: (path) => {
				const file = mock.vault.getFileByPath(path);
				return file === null
					? Promise.reject(new Error(`no such file: ${path}`))
					: mock.vault.cachedRead(file).then((content) => ({
							content,
							size: new TextEncoder().encode(content).byteLength,
							mtime: file.stat.mtime,
						}));
			},
		},
		structure: {
			getStructure: () => Promise.resolve(null),
			resolveLink: (linkpath, sourcePath) => {
				ledger.resolutions.push({ linkpath, sourcePath });
				const file = resolveTarget(linkpath, sourcePath);
				return Promise.resolve(file === null ? null : vaultFileOf(file));
			},
			linkSnapshot: () => {
				ledger.linkSnapshots += 1;
				return Promise.resolve(
					linkSnapshot(
						JSON.parse(JSON.stringify(mock.metadataCache.resolvedLinks)) as Record<
							string,
							Record<string, number>
						>,
						JSON.parse(JSON.stringify(mock.metadataCache.unresolvedLinks)) as Record<
							string,
							Record<string, number>
						>,
					),
				);
			},
		},
	};
}

/** An app over the spy ports, with the same journal and clock discipline as the shared fixture. */
function appWithSpyingPorts(fixture: Parameters<typeof createMockApp>[0], overrides: AppServices = {}) {
	const mock = createMockApp(fixture);
	const ledger: SpyLedger = { resolutions: [], linkSnapshots: 0 };
	const environment = overrides.environment ?? fixedEnvironment();

	return {
		app: createApp({
			transport: TRANSPORT_ON,
			vault: spyingPorts(mock, ledger),
			journal: overrides.journal ?? new ChangeJournal(),
			environment,
			pluginVersion: '0.0.0-test',
			// The shared permissive admission, not a second copy of it: the note routes take
			// admission before touching the vault, so this app needs a runtime.
			search: defaultSearchRuntime(),
			...overrides,
		}),
		mock,
		ledger,
	};
}

/* ------------------------------------------------------------------------- *
 * Tests
 * ------------------------------------------------------------------------- */

describe('GET /v1/note/links', () => {
	it('serves the graph on GET, and serves nothing else on any other method', async () => {
		const { app, mock } = appWithMockVault(vault());

		const response = await app.request(ask(ROADMAP));
		const body = await readSuccess<LinksBody>(response);

		expect(response.status).toBe(200);
		expect(response.headers.get('content-type')).toContain('application/json');
		expect(body.data.path).toBe(ROADMAP);
		// One read of one file: this route reads the note and nothing else.
		expect(mock.reads.total).toBe(1);
		expect(mock.reads.callsFor(ROADMAP).map((call) => call.via)).toEqual(['cachedRead']);

		for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
			expect((await app.request(ask(ROADMAP), { method })).status).not.toBe(200);
		}
	});

	it('takes the links from the bytes, never from the cached structure', async () => {
		// The load-bearing case. The cache claims the note links `Index`, which resolves to a
		// real file; the body never writes it. A response listing `Index.md` would be confidently
		// wrong, and `inbound` is the only part of this route that is allowed to come from the
		// cache at all.
		const { app } = appWithMockVault(vault());

		const body = await readSuccess<LinksBody>(await app.request(ask(ROADMAP, '&direction=out')));

		expect(body.data.outbound).toEqual([{ target: RESEARCH, link_count: 2, resolved: true }]);
		expect(body.data.unresolved).toEqual([{ linktext: 'Missing Note', from: ROADMAP }]);
		// Three cached links, two written ones, and the extra cached link is nowhere.
		expect(JSON.stringify(body)).not.toContain('Index.md');
		expect(body.data.outbound).toHaveLength(1);
	});

	it('reports no link for an unclosed bracket, and none inside a fence', async () => {
		// Half a link is a typo. Reporting `Projects/Typo` would send an agent after a note that
		// does not exist, and reporting the bracketed text on the next line would be worse.
		const { app } = appWithMockVault(vault());

		const body = await readSuccess<LinksBody>(await app.request(ask(ROADMAP, '&direction=out')));

		const written = [
			...body.data.outbound?.map((row) => row.target) ?? [],
			...body.data.unresolved?.map((row) => row.linktext) ?? [],
		];
		expect(written).not.toContain('Projects/Typo');
		expect(written).not.toContain('Fenced Link');
		expect(written).not.toContain('Fenced');
	});

	it('counts what links here, from the link index, with one item per source row', async () => {
		// `Index.md` and `Projects/Research.md` both link here. Three source rows exist, and the
		// walk visits all three — including the note itself, whose own outbound row it does not
		// need. That cost is charged to `max_inbound_rows`; `returned_items` counts the links returned.
		const { app } = appWithMockVault(vault());

		const body = await readSuccess<LinksBody>(await app.request(ask(ROADMAP, '&direction=in')));

		expect(body.data.inbound).toEqual([
			{ source: 'Index.md', link_count: 1 },
			{ source: RESEARCH, link_count: 1 },
		]);
		// Direction=in answers no question about what this note points at, so those parts are
		// absent rather than empty: they were not asked for.
		expect('outbound' in body.data).toBe(false);
		expect('unresolved' in body.data).toBe(false);
		expect(body.meta.budget?.returned_items).toBe(2);
	});

	it('visits every source row for the count, and charges the page only for links', async () => {
		// The walk is unchanged: three source rows exist and all three are visited, because a
		// count assembled from a partial walk is a wrong count wearing a number. What changed is
		// who pays. `max_inbound_rows=1` abandons the walk and publishes `null`; the default
		// walks all three and returns two rows.
		const { app } = appWithMockVault(vault());

		const capped = await readSuccess<LinksBody>(
			await app.request(ask(ROADMAP, '&direction=in&max_inbound_rows=1')),
		);
		expect(capped.data.inbound).toBeNull();
		expect(capped.meta.omitted).toContainEqual({ path: ROADMAP, reason: 'max_items', relation: 'inbound' });

		const whole = await readSuccess<LinksBody>(await app.request(ask(ROADMAP, '&direction=in')));
		expect(whole.data.inbound).toHaveLength(2);
		expect(whole.meta.omitted).toEqual([]);
		expect(whole.meta.budget?.returned_items).toBe(2);
	});

	it('returns both directions at once, and defaults to out', async () => {
		const { app } = appWithMockVault(vault());

		const defaulted = await readSuccess<LinksBody>(await app.request(ask(ROADMAP)));
		expect(defaulted.data.direction).toBe('out');
		expect('inbound' in defaulted.data).toBe(false);

		const both = await readSuccess<LinksBody>(await app.request(ask(ROADMAP, '&direction=both')));
		expect(both.data.direction).toBe('both');
		expect(both.data.outbound).toHaveLength(1);
		expect(both.data.inbound).toHaveLength(2);
		expect(both.data.unresolved).toHaveLength(1);
	});

	it('direction=out never touches the link index', async () => {
		// The cost claim, measured rather than asserted in prose: the ledger proves which port
		// method ran, and the read ledger
		// proves no other note's bytes were read to find out.
		const { app, mock, ledger } = appWithSpyingPorts(vault());

		const body = await readSuccess<LinksBody>(await app.request(ask(ROADMAP, '&direction=out')));

		expect(ledger.linkSnapshots).toBe(0);
		expect(mock.reads.total).toBe(1);
		expect(mock.reads.calls.map((call) => call.path)).toEqual([ROADMAP]);
		expect(body.meta.budget?.returned_items).toBe(2);
		expect(body.meta.budget?.returned_bytes).toBeGreaterThan(0);
		expect(body.meta.omitted).toEqual([]);

		// The same request with a direction that needs the index does reach it, which is what
		// makes the count above meaningful rather than an accident of the fixture.
		const inbound = await readSuccess<LinksBody>(await app.request(ask(ROADMAP, '&direction=in')));
		expect(ledger.linkSnapshots).toBe(1);
		expect(inbound.data.inbound).toHaveLength(2);
	});

	it('reports a walk that did not finish as null, and names what it dropped', async () => {
		// A walk that stopped halfway has a lower bound, not a count. Publishing the lower bound
		// would be a wrong answer wearing a number, so the field is null and the omission names
		// the relation. `direction=out` is unaffected: it never walks the table.
		//
		// `max_inbound_rows`, not `max_results`: the walk is work and the response is a page,
		// and one knob serving both meant asking for fewer results silently abandoned the walk.
		const { app } = appWithMockVault(vault());

		const body = await readSuccess<LinksBody>(
			await app.request(ask(ROADMAP, '&direction=in&max_inbound_rows=1')),
		);

		expect(body.data.inbound).toBeNull();
		expect(body.meta.truncated).toBe(true);
		expect(body.meta.omitted).toContainEqual({ path: ROADMAP, reason: 'max_items', relation: 'inbound' });
		expect(body.meta.warnings.join(' ')).toContain('backlinks');
		// Outbound is a different question and was not asked for, so it is not "refused".
		expect('outbound' in body.data).toBe(false);
		expect(body.meta.omitted).toHaveLength(1);

		const cheap = await readSuccess<LinksBody>(await app.request(ask(ROADMAP, '&direction=out&max_inbound_rows=1')));
		expect(cheap.meta.omitted).toEqual([]);
		expect(cheap.meta.truncated).toBe(false);
	});

	it('prices the walk and the page separately', async () => {
		// The point of `max_inbound_rows`: a caller who asks for a *smaller page* must not have
		// their inbound walk abandoned, and a caller who caps the walk must not have their page
		// shrunk. Before the split one budget served both, so neither was expressible.
		const { app } = appWithMockVault(vault());

		const full = await readSuccess<LinksBody>(await app.request(ask(ROADMAP, '&direction=in')));
		expect(full.data.inbound).not.toBeNull();
		expect(full.meta.truncated).toBe(false);

		// A page of 1 does not touch the walk at all: the rest is on the next page.
		const smallPage = await readSuccess<LinksBody>(
			await app.request(ask(ROADMAP, '&direction=in&max_results=1')),
		);
		expect(smallPage.data.inbound).toEqual(full.data.inbound?.slice(0, 1));
		expect(smallPage.meta.next_cursor).toBeDefined();
	});

	it('says what a tiny page left out, and where to carry on', async () => {
		const { app } = appWithMockVault(vault());

		const { body, bytes } = await readSuccessWithSize<LinksBody>(
			await app.request(ask(ROADMAP, '&direction=both&max_response_bytes=60')),
		);

		expect(body.meta.truncated).toBe(true);
		expect('inbound' in body.data).toBe(false);
		expect(body.meta.omitted).toEqual([{ path: RESEARCH, reason: 'max_bytes' }]);
		expect(body.meta.next_cursor).toBeDefined();
		// Not `toBeLessThanOrEqual(60)`: `max_response_bytes` bounds the *payload*, and this
		// number is the whole response including the envelope that reports it. What it must be
		// is the truth — `docs/internal/audit-repository.md` R-006, and the omission above is the
		// evidence that the ceiling did bound the payload.
		expect(body.meta.returned_bytes).toBe(bytes);
	});

	it('declares its truncation metadata and reports what it spent', async () => {
		const { app } = appWithMockVault(vault());

		const body = await readSuccess<LinksBody>(await app.request(ask(ROADMAP, '&direction=both')));

		expect(body.meta.truncated).toBe(false);
		expect(body.meta.omitted).toEqual([]);
		expect('next_cursor' in body.meta).toBe(false);
		expect(body.meta.budget).toEqual({
			requested_bytes: MAX_BYTES_PER_RESPONSE,
			returned_bytes: body.meta.returned_bytes ?? 0,
			requested_items: 100,
			returned_items: 4,
		});
		expect(body.meta.returned_bytes).toBeGreaterThan(0);
	});

	it('gives every link of a much-linked note once, in small pages, in each direction', async () => {
		const names = Array.from({ length: 900 }, (_, index) => `Folder ${String(index % 3)}/Note ${String(index)}`);
		const { app } = appWithMockVault({
			files: [
				{
					path: 'Star.md',
					content: `---\nrelated: ${JSON.stringify(names.slice(0, 120).map((name) => `[[${name}]]`))}\n---\n${names.slice(100, 250).map((name) => `[[${name}]]`).join(' ')}`,
					links: [],
				},
				...names.map((name) => ({ path: `${name}.md`, content: '[[Star]]', links: ['Star'] })),
			],
		});
		for (const [query, expected] of [['&direction=in', 900], ['&direction=out', 250], ['&direction=both', 1_150], ['&direction=in&path_prefix=Folder 1/', 300]] as const) {
			const seen: string[] = [];
			let cursor: string | undefined;
			let pages = 0;
			do {
				const { body, bytes } = await readSuccessWithSize<LinksBody>(
					await app.request(ask('Star.md', `${query}${cursor === undefined ? '' : `&cursor=${cursor}`}`)),
				);
				expect(bytes).toBeLessThan(15_000);
				seen.push(...(body.data.outbound ?? []).map(({ target }) => `out ${target}`), ...(body.data.inbound ?? []).map(({ source }) => `in ${source}`));
				cursor = body.meta.next_cursor;
				pages += 1;
			} while (cursor !== undefined && pages < 20);
			expect(pages).toBe(Math.ceil(expected / 100));
			expect(seen).toHaveLength(expected);
			expect(new Set(seen).size).toBe(expected);
		}
	});

	it('reports a note with no links at all as empty rather than absent', async () => {
		// `[]` means "this note links to nothing"; an absent key means "not returned". Only
		// `meta.omitted` tells the two apart, so the schema has to keep them distinct.
		const { app } = appWithMockVault({ files: [{ path: ROADMAP, content: 'just prose\n' }] });

		const body = await readSuccess<LinksBody>(await app.request(ask(ROADMAP, '&direction=both')));

		expect(body.data.outbound).toEqual([]);
		expect(body.data.unresolved).toEqual([]);
		expect(body.data.inbound).toEqual([]);
		expect(body.meta.omitted).toEqual([]);
		expect(body.meta.truncated).toBe(false);
	});

	it('resolves the same spelling to different notes in different folders', async () => {
		// Obsidian resolves a link relative to the file it appears in, so `[[Beta]]` under
		// `Notes/` and under `Archive/` name two different notes. The route must pass the source
		// path — the port requires the argument precisely so no caller can default it to the
		// root — and the response must then report two different targets, or it has answered
		// nothing.
		const { app, ledger } = appWithSpyingPorts({
			files: [
				{ path: 'Notes/Beta.md', content: '# Beta\n' },
				{ path: 'Archive/Beta.md', content: '# Beta\n' },
				{ path: 'Notes/Alpha.md', content: 'Beside me: [[Beta]]' },
				{ path: 'Archive/Alpha.md', content: 'Beside me: [[Beta]]' },
			],
		});

		const notes = await readSuccess<LinksBody>(await app.request(ask('Notes/Alpha.md', '&direction=out')));
		const archive = await readSuccess<LinksBody>(await app.request(ask('Archive/Alpha.md', '&direction=out')));

		expect(notes.data.outbound).toEqual([{ target: 'Notes/Beta.md', link_count: 1, resolved: true }]);
		expect(archive.data.outbound).toEqual([{ target: 'Archive/Beta.md', link_count: 1, resolved: true }]);
		// And the source path really reached the resolver, rather than being defaulted away.
		expect(ledger.resolutions).toEqual([
			{ linkpath: 'Beta', sourcePath: 'Notes/Alpha.md' },
			{ linkpath: 'Beta', sourcePath: 'Archive/Alpha.md' },
		]);
	});

	it('resolves an alias to the same note and counts every occurrence once', async () => {
		// Three spellings of one reference: the same target written twice, once through an alias,
		// and once as a markdown link with the path. One target, one row, count three.
		const { app, ledger } = appWithSpyingPorts({
			files: [
				{ path: RESEARCH, content: '# Research\n' },
				{ path: ROADMAP, content: '[[Projects/Research]] [[Projects/Research|the paper]] [r](Projects/Research.md)' },
			],
		});

		const body = await readSuccess<LinksBody>(await app.request(ask(ROADMAP, '&direction=out')));

		expect(body.data.outbound).toEqual([{ target: RESEARCH, link_count: 3, resolved: true }]);
		// Two distinct spellings, so two resolver calls — not one per occurrence.
		expect(ledger.resolutions).toHaveLength(2);
	});

	it('resolves a link that carries a heading fragment, stripping the fragment first', async () => {
		// `[[Research#Goals]]` names the same note as `[[Research]]`. Handing the resolver the
		// whole string would resolve nothing, and the note would be reported as a broken
		// reference that is not broken.
		const { app } = appWithSpyingPorts({
			files: [
				{ path: RESEARCH, content: '# Research\n' },
				{ path: ROADMAP, content: 'See [[Projects/Research#Goals]].' },
			],
		});

		const body = await readSuccess<LinksBody>(await app.request(ask(ROADMAP, '&direction=out')));

		expect(body.data.outbound).toEqual([{ target: RESEARCH, link_count: 1, resolved: true }]);
		expect(body.data.unresolved).toEqual([]);
	});

	it('counts links in properties with those in the text, without touching the link index', async () => {
		const { app, mock, ledger } = appWithSpyingPorts({
			files: [
				{ path: RESEARCH, content: '# Research\n' },
				{ path: 'Other.md', content: '# Other\n' },
				{
					path: ROADMAP,
					content: [
						'---', 'up: "[[Projects/Research]]"', 'related: ["[[Gone]]", "[[Projects/Research|r]]"]', '---',
						'[[Other]] [[Projects/Research]] [t](No%20Such.md)', '',
					].join('\n'),
				},
			],
		});

		const body = await readSuccess<LinksBody>(await app.request(ask(ROADMAP, '&direction=out')));
		expect(body.data.outbound).toEqual([
			{ target: RESEARCH, link_count: 3, resolved: true },
			{ target: 'Other.md', link_count: 1, resolved: true },
		]);
		expect(body.data.unresolved).toEqual([
			{ linktext: 'Gone', from: ROADMAP },
			{ linktext: 'No%20Such.md', from: ROADMAP },
		]);
		expect(ledger.linkSnapshots).toBe(0);
		expect(mock.reads.total).toBe(1);

		const inFolder = await readSuccess<LinksBody>(await app.request(ask(ROADMAP, '&direction=out&path_prefix=Projects')));
		expect(inFolder.data.outbound).toEqual([{ target: RESEARCH, link_count: 3, resolved: true }]);
		expect('unresolved' in inFolder.data).toBe(false);
	});

	it('keeps a wikilink and a markdown link apart when they are written alike', async () => {
		const { app } = appWithSpyingPorts({
			files: [{ path: 'A B.md', content: '' }, { path: ROADMAP, content: '[[A%20B]] [t](A%20B)' }],
		});

		const body = await readSuccess<LinksBody>(await app.request(ask(ROADMAP)));
		expect(body.data.outbound).toEqual([{ target: 'A B.md', link_count: 1, resolved: true }]);
		expect(body.data.unresolved).toEqual([{ linktext: 'A%20B', from: ROADMAP }]);
	});

	it('normalises the path it was given and answers with the canonical one', async () => {
		const { app } = appWithMockVault(vault());

		const body = await readSuccess<LinksBody>(
			await app.request(ask('Projects//./Roadmap.md', '&direction=out')),
		);

		expect(body.data.path).toBe(ROADMAP);
	});

	it('refuses a path that fails the policy, without echoing it', async () => {
		const { app } = appWithMockVault(vault());

		for (const path of ['/etc/passwd', 'Projects/../../secrets.md', '.obsidian/plugins/x.md', '']) {
			const body = await readFailure(await app.request(ask(path)), 400, 'INVALID_PATH');
			expect(body.error.recovery?.action).toBe('retry_with_vault_relative_path');
			expect(JSON.stringify(body)).not.toContain('secrets.md');
		}
	});

	it('refuses a missing path parameter with the field named', async () => {
		const { app } = appWithMockVault(vault());

		const body = await readFailure(await app.request('/v1/note/links'), 400, 'INVALID_ARGUMENT');

		expect(body.error.recovery?.parameters).toMatchObject({ fields: ['path'] });
		expect(body.error.code).not.toBe('INTERNAL_ERROR');
	});

	it('refuses a direction outside the closed set, naming what it accepts', async () => {
		const { app } = appWithMockVault(vault());

		for (const value of ['outbound', 'bothways', '', 'IN', 'out|in']) {
			const body = await readFailure(await app.request(ask(ROADMAP, `&direction=${encodeURIComponent(value)}`)), 400, 'INVALID_ARGUMENT');

			expect(body.error.retryable).toBe(false);
			expect(body.error.recovery).toMatchObject({
				action: 'correct_request_parameters',
				parameters: { parameter: 'direction', accepted: ['out', 'in', 'both'] },
			});
			// The rejected value is not echoed: it is caller-supplied, unbounded, and the agent
			// sent it.
			//
			// Checked case-insensitively against a value long enough not to occur by accident
			// in the envelope's own vocabulary — `IN` is a substring of `INVALID_ARGUMENT`,
			// so a naive substring assertion fails on the error code rather than on an echo.
			const echoed = JSON.stringify(body).toLowerCase();
			if (value === '') {
				expect(echoed).not.toContain('direction=');
			} else {
				expect(echoed).not.toContain(value.toLowerCase().slice(0, 4) + value.toLowerCase().slice(-4));
			}
		}
	});

	it('refuses a note that is not there, and says how to find the one that is', async () => {
		const { app } = appWithMockVault(vault());

		const body = await readFailure(await app.request(ask('Projects/Gone.md')), 404, 'NOTE_NOT_FOUND');

		expect(body.error.retryable).toBe(false);
		expect(body.error.recovery).toMatchObject({ action: 'search_metadata', tool: 'search_metadata' });
	});

	it('refuses a budget above the published ceiling with 413', async () => {
		const { app } = appWithMockVault(vault());

		const body = await readFailure(
			await app.request(ask(ROADMAP, `&max_response_bytes=${String(MAX_BYTES_PER_RESPONSE + 1)}`)),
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

		const body = await readFailure(await app.request(ask(ROADMAP)), 503, 'TRANSPORT_DISABLED');

		expect(body.error.recovery).toMatchObject({ action: 'enable_transport' });
	});

	it('refuses a credential that does not hold every scope the route published', async () => {
		// `x-scopes` is a promise the server checks. An agent that read the document and minted a
		// `vault:read`-only credential must actually be refused, even for `direction=out`, which
		// reads the note's own bytes: the question asked is about the graph.
		const withScopes = (scopes: readonly (typeof SCOPES)[number][]) => ({
			identify: (): Promise<CallerIdentity | null> =>
				Promise.resolve({ credentialId: 'cred_narrow', label: 'narrow', tier: 'session' as const, parentId: 'cred_parent', expiresAt: null, limit: null, scopes }),
		});

		for (const scopes of [[], ['metadata:read'], ['vault:read'], ['links:read']] as const) {
			const { app } = appWithMockVault(vault(), { auth: withScopes([...scopes]) });
			const body = await readFailure(await app.request(ask(ROADMAP)), 403, 'PERMISSION_DENIED');
			expect(body.error.recovery?.action).toBe('mint_credential');
		}

		const { app } = appWithMockVault(vault(), { auth: withScopes(['vault:read', 'links:read']) });
		await readSuccess(await app.request(ask(ROADMAP)));
	});

	it('records no journal entry for a request it served, and charges no read for one it could not serve', async () => {
		const identity: CallerIdentity = {
			credentialId: 'cred_reader',
			label: 'reader',
			tier: 'session', parentId: 'cred_parent', expiresAt: null, limit: null,
			scopes: ['vault:read', 'links:read'],
		};
		const { app, journal, mock } = appWithMockVault(vault(), {
			auth: { identify: () => Promise.resolve(identity) },
		});

		await readSuccess(await app.request(ask(ROADMAP, '&direction=both')));
		expect(journal.length).toBe(0);

		// `docs/internal/concurrency.md` meters file reads, so a 404 for a path nobody committed is one
		// metadata lookup and zero bytes of content.
		await readFailure(await app.request(ask('Projects/Gone.md')), 404, 'NOTE_NOT_FOUND');
		expect(mock.reads.total).toBe(1);
	});

	it('is core: it answers with every feature off', async () => {
		// Registered unconditionally. A capability that vanished when a toggle was off could not
		// tell an agent it was off — AGENTS.md rule 4.
		const { app } = appWithMockVault(vault(), {
			features: { enabled: () => [], dependencies: () => NO_DEPENDENCIES },
		});

		await readSuccess(await app.request(ask(ROADMAP)));
		expect(ANONYMOUS_CALLER.tier).toBeNull();
	});
});
