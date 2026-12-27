import { describe, expect, it } from 'vitest';

import type { TFile, Vault } from 'obsidian';

import { createMockApp, type MockFile } from '../mocks/obsidian.js';
import { createVaultReader, fileOf, structureOf } from '../../src/integrations/obsidian-vault.js';
import {
	linkSnapshot,
	linkedSources,
	linksFrom,
	propertyNumber,
	propertyString,
	type VaultFile,
	type VaultPorts,
} from '../../src/core/vault/ports.js';

/**
 * The seam between the port and the mock harness.
 *
 * `src/integrations/obsidian-vault.ts` adapts a real `Vault`/`MetadataCache` to
 * `VaultPorts`; this file drives the same port through `createMockApp`. Where the two
 * disagree, one of them is wrong — which is the failure a seam test exists to catch,
 * and the reason the mock is coverage rather than decoration.
 *
 * No `obsidian` import, not even a value import: the suite must pass with the package
 * absent, because it ships no runtime.
 */

/**
 * The port, assembled over the mock.
 *
 * Deliberately hand-assembled rather than importing a helper from the adapter, so this
 * file cannot pass by reusing the adapter's own assumptions.
 *
 * `getStructure` is the one place the two shapes meet. The mock returns Obsidian's
 * `CachedMetadata`, whose `frontmatter` is `Record<string, any>`; the port declares
 * `CachedStructure`, whose `properties` is narrowed to `unknown` values. The conversion
 * is a narrowing, and it is exercised here rather than trusted — see the test below.
 */
function portsOver(app: ReturnType<typeof createMockApp>): VaultPorts {
	// The conversion is the adapter's, not a copy of it. `fileOf` and `structureOf` are
	// pure and the adapter imports `obsidian` type-only, so calling them here needs no
	// runtime — and using the real converters rather than a reimplementation is the
	// whole point of a seam test: it exercises the mapping from Obsidian's shapes to the
	// port's, which is where the two could disagree.
	const toVaultFile = (file: MockFile | null): VaultFile | null =>
		file === null ? null : fileOf(file as unknown as TFile);

	return {
		files: {
			getFile: async (path) => toVaultFile(app.vault.getFileByPath(path)),
			listMarkdownFiles: async () =>
				app.vault.getMarkdownFiles().map((file) => toVaultFile(file) as VaultFile),
			read: async (path) => {
				const file = app.vault.getFileByPath(path);
				if (file === null) {
					throw new Error(`no such file: ${path}`);
				}
				const content = await app.vault.cachedRead(file);
				return {
					content,
					size: Buffer.byteLength(content, 'utf8'),
					mtime: file.stat.mtime,
				};
			},
		},
		structure: {
			getStructure: async (path) => {
				const cache = app.metadataCache.getCache(path);
				return cache === null ? null : structureOf(cache);
			},
			resolveLink: async (linkpath, sourcePath) =>
				toVaultFile(app.metadataCache.getFirstLinkpathDest(linkpath, sourcePath)),
			linkSnapshot: async () =>
				linkSnapshot(app.metadataCache.resolvedLinks, app.metadataCache.unresolvedLinks),
		},
	};
}

describe('the mock satisfies the port', () => {
	it('resolves a file, and reports a miss as null rather than throwing', async () => {
		const ports = portsOver(createMockApp({ files: [{ path: 'Alpha.md', content: '# Alpha\n' }] }));

		const found = await ports.files.getFile('Alpha.md');

		expect(found?.path).toBe('Alpha.md');
		// A lookup that finds nothing is an ordinary answer; the route layer decides
		// whether that is NOTE_NOT_FOUND or a legitimate absence.
		expect(await ports.files.getFile('Nowhere.md')).toBeNull();
	});

	it('lists markdown files without reading any bytes', async () => {
		const app = createMockApp({
			files: [{ path: 'Alpha.md' }, { path: 'Notes/Beta.md' }],
		});

		const listed = await portsOver(app).files.listMarkdownFiles();

		expect(listed.map((f) => f.path)).toEqual(['Alpha.md', 'Notes/Beta.md']);
		// Listing is a metadata operation, which is what makes pre-filtering free.
		expect(app.reads.total).toBe(0);
	});

	it('records every content read, so a scan can be charged honestly', async () => {
		const app = createMockApp({ files: [{ path: 'Alpha.md', content: 'alpha\n' }] });
		const ports = portsOver(app);

		await ports.files.read('Alpha.md');
		await ports.files.read('Alpha.md');

		expect(app.reads.total).toBe(2);
		expect(app.reads.callsFor('Alpha.md').map((c) => c.via)).toEqual(['cachedRead', 'cachedRead']);
	});

	it('returns null for a cache miss instead of substituting a guess', async () => {
		// Obsidian has not indexed a brand-new file. That is a real state, and
		// substituting a parse-from-nothing would be a lie about what the cache said.
		const app = createMockApp({ files: [{ path: 'Fresh.md', cached: false, content: 'x\n' }] });

		expect(await portsOver(app).structure.getStructure('Fresh.md')).toBeNull();
	});

	it('resolves a link by exact path first, and refuses an ambiguous basename', async () => {
		const app = createMockApp({
			files: [
				{ path: 'Notes/One/Target.md' },
				{ path: 'Notes/Two/Target.md' },
				{ path: 'Alpha.md' },
			],
		});
		const ports = portsOver(app);

		// An exact path always wins.
		expect((await ports.structure.resolveLink('Notes/Two/Target', 'Alpha.md'))?.path).toBe(
			'Notes/Two/Target.md',
		);
		// `Target` names two different files, and the harness refuses rather than
		// guessing: a resolver that picks one arbitrarily sends an agent to the wrong
		// note, which corrupts rather than merely omits.
		expect(await ports.structure.resolveLink('Target', 'Alpha.md')).toBeNull();
		expect(await ports.structure.resolveLink('Nowhere', 'Alpha.md')).toBeNull();
	});

	it('surfaces a configured read failure to the caller rather than swallowing it', async () => {
		const app = createMockApp({
			files: [{ path: 'Broken.md', readError: 'EIO: i/o failure' }],
		});
		const file = app.vault.getFileByPath('Broken.md');

		expect(file).not.toBeNull();
		await expect(app.vault.cachedRead(file!)).rejects.toThrow();
	});
});

describe('the torn read the snapshot rule exists for', () => {
	it('lets the bytes move on underneath a cache that has not caught up', async () => {
		// `getFileCache` and `cachedRead` are not atomic. A note can change between
		// them, so a response assembled from both halves at once can describe a
		// revision that never existed. The mock makes that state expressible.
		const app = createMockApp({
			files: [
				{
					path: 'Alpha.md',
					content: '---\nstatus: active\n---\n\n# Original\n',
					contentAfterFirstRead: '---\nstatus: draft\n---\n\n# Original\n',
					properties: { status: 'draft' },
				},
			],
		});
		const ports = portsOver(app);
		const file = await ports.files.getFile('Alpha.md');
		const mockFile = app.vault.getFileByPath('Alpha.md');

		expect(file).not.toBeNull();
		expect(mockFile).not.toBeNull();

		const first = await app.vault.cachedRead(mockFile!);
		const cached = app.metadataCache.getCache('Alpha.md');

		// First read and cache: already disagreeing, because the cache indexed the
		// file after it changed on disk.
		expect(first).toContain('status: active');
		expect(cached?.frontmatter?.['status']).toBe('draft');

		// Second read: the bytes move again, the cache still does not.
		const second = await app.vault.cachedRead(mockFile!);
		expect(second).toContain('status: draft');
		expect(app.metadataCache.getCache('Alpha.md')?.frontmatter?.['status']).toBe('draft');
		expect(app.reads.callsFor('Alpha.md')).toHaveLength(2);
	});

	it('exposes the cache in Obsidian’s own shape, which the port does not name', () => {
		// The mock models the Obsidian API; the port declares `CachedStructure`, whose
		// properties field is a narrowed copy rather than Obsidian's `Record<string, any>`.
		// Converting between them is `structureOf` in src/integrations/obsidian-vault.ts,
		// and that conversion needs a real `CachedMetadata`.
		//
		// So the seam cannot be closed without a vault, and saying so here is more useful
		// than a shim that would quietly hide the difference. What this asserts is that
		// the harness deliberately stops at the Obsidian boundary.
		const app = createMockApp({ files: [{ path: 'Alpha.md', properties: { status: 'active' } }] });
		const cached = app.metadataCache.getCache('Alpha.md');

		expect(cached).not.toBeNull();
		expect(cached).toHaveProperty('frontmatter');
		expect(cached).not.toHaveProperty('properties');
	});
});

describe('linkSnapshot', () => {
	it('is independent of the live resolvedLinks object', async () => {
		// The real `metadataCache.resolvedLinks` is live and mutable, and Obsidian
		// exposes no backlink helper, so the port must hand out a copy. Mutating the
		// source afterwards must not reach a snapshot already taken — that is the whole
		// "snapshotted before iterating" rule.
		//
		// Direction, from obsidian.d.ts: the table maps each *source* path to its
		// destinations with a count. It is a forward-link index, so an inbound-link
		// query has to scan it rather than look one key up — which is why backlinks are
		// a whole-vault operation and cost what they cost.
		const app = createMockApp({
			files: [{ path: 'Alpha.md', links: ['Beta.md'] }, { path: 'Beta.md' }],
		});
		const snapshot = await portsOver(app).structure.linkSnapshot();

		app.metadataCache.resolvedLinks['Alpha.md'] = { 'Injected.md': 9 };

		expect(snapshot.resolved['Alpha.md']).toEqual({ 'Beta.md': 1 });
		expect(snapshot.resolved['Injected.md']).toBeUndefined();
	});

	it('freezes the snapshot so a caller cannot mutate shared state', async () => {
		const app = createMockApp({ files: [{ path: 'Alpha.md', links: ['Beta.md'] }] });
		const snapshot = await portsOver(app).structure.linkSnapshot();

		expect(Object.isFrozen(snapshot)).toBe(true);
		expect(Object.isFrozen(snapshot.resolved)).toBe(true);
	});

	it('lists sources in a reproducible order', async () => {
		const app = createMockApp({
			files: [
				{ path: 'Target.md' },
				{ path: 'Other.md' },
				{ path: 'Zed.md', links: ['Target.md'] },
				{ path: 'Ann.md', links: ['Target.md', 'Other.md'] },
			],
		});
		const snapshot = await portsOver(app).structure.linkSnapshot();

		// Sources, sorted, so a response built from the graph is byte-identical
		// across runs. Note the keys are destinations, which is exactly why an
		// inbound-link query has to scan the whole table.
		expect(linkedSources(snapshot.resolved)).toEqual(['Ann.md', 'Zed.md']);
	});

	it('records an unresolvable link as unresolved rather than dropping it', async () => {
		const app = createMockApp({ files: [{ path: 'Alpha.md', links: ['Nowhere.md'] }] });
		const snapshot = await portsOver(app).structure.linkSnapshot();

		// Broken references are frequently exactly what an agent is looking for, so
		// they are a first-class signal rather than an absence.
		expect(snapshot.unresolved['Alpha.md']).toEqual({ 'Nowhere.md': 1 });
		expect(snapshot.resolved['Alpha.md']).toBeUndefined();
	});

	it('distinguishes "no links recorded" from "count zero"', () => {
		const snapshot = linkSnapshot({ 'A.md': {} }, {});

		// A missing key and an empty row are different answers, which is why the
		// accessor returns undefined rather than an empty object.
		expect(linksFrom(snapshot.resolved, 'A.md')).toEqual({});
		expect(linksFrom(snapshot.resolved, 'Nowhere.md')).toBeUndefined();
	});
});

describe('boundary narrowers', () => {
	it('accepts a value of the declared type and rejects everything else', () => {
		expect(propertyString({ status: 'active' }, 'status')).toBe('active');
		expect(propertyString({ status: 1 }, 'status')).toBeUndefined();
		expect(propertyString({}, 'status')).toBeUndefined();

		expect(propertyNumber({ count: 3 }, 'count')).toBe(3);
		// Numeric strings are not coerced: a property that means "3" and one that means
		// the number 3 are not the same thing to an agent.
		expect(propertyNumber({ count: '3' }, 'count')).toBeUndefined();
	});
});
describe('the snapshot carries the stat that describes its own bytes', () => {
	it('reports a size equal to the content returned, not a stale declaration', async () => {
		// `mtime` and `size` used to come from a projection taken *before* the read, so a
		// concurrent write could produce a response claiming `size: 12` beside 400 bytes
		// of content. The two numbers describe different instants and an agent has no way
		// to tell which is right.
		const app = createMockApp({
			files: [{ path: 'Alpha.md', content: 'a'.repeat(400), mtime: 1_700_000_000_000 }],
		});
		const ports = portsOver(app);

		const snapshot = await ports.files.read('Alpha.md');

		expect(snapshot.size).toBe(400);
		expect(Buffer.byteLength(snapshot.content, 'utf8')).toBe(snapshot.size);
		expect(snapshot.mtime).toBe(1_700_000_000_000);
	});

	it('counts UTF-8 bytes, not characters', async () => {
		// A three-byte character counted as one would understate the size by 2x and make
		// the number useless for byte budgeting, which is the unit the whole API budgets in.
		const app = createMockApp({ files: [{ path: 'メモ.md', content: 'メモ' }] });
		const snapshot = await portsOver(app).files.read('メモ.md');

		expect(snapshot.content).toBe('メモ');
		expect(snapshot.size).toBe(6);
		expect(snapshot.size).not.toBe(2);
	});
});

/**
 * The plaintext gate on the real reader.
 *
 * `docs/internal/audit-obsidian-api.md` OBS-API-002: `cachedRead` reads "a plaintext file"
 * and checks nothing, so a PNG came back as U+FFFD mojibake with a `size` that
 * contradicted `stat.size` and a confident 200. The refusal lives in
 * `createVaultReader`, and the seam tests above hand-assemble their own reader — so
 * nothing else in this suite reaches it.
 *
 * That is possible to test because the adapter imports `obsidian` type-only: the
 * mock vault can stand in for a real one without a running editor.
 */
describe('the reader refuses a file that is not a note', () => {
	const reader = (fixture: Parameters<typeof createMockApp>[0]) =>
		createVaultReader(createMockApp(fixture).vault as unknown as Vault);

	it('reads a Markdown note, including one whose name is not ASCII', async () => {
		// The Unicode name is the point: a gate written as a byte or regex test on the path
		// would refuse this note, which is the failure mode the `extension` field exists to
		// avoid. The mock derives `extension` from the basename, as Obsidian does.
		const snapshot = await reader({
			files: [{ path: 'Notes/Caf\u00e9.md', content: '# Caf\u00e9\n' }],
		}).read('Notes/Caf\u00e9.md');

		expect(snapshot.content).toBe('# Caf\u00e9\n');
	});

	it('refuses a binary attachment instead of returning mojibake', async () => {
		const port = reader({ files: [{ path: 'Attachments/diagram.png', content: '\u0089PNG\r\n' }] });

		await expect(port.read('Attachments/diagram.png')).rejects.toMatchObject({
			code: 'INVALID_ARGUMENT',
			details: { reason: 'not_a_note', extension: 'png', accepted: 'md' },
		});
	});

	it('refuses another Obsidian text format too, not only images', async () => {
		// `md` is an allowlist, not a denylist of binary types. A `.canvas` is text, and
		// decoding it as a note would produce headings and frontmatter that mean nothing.
		const port = reader({ files: [{ path: 'Board.canvas', content: '{"nodes":[]}' }] });

		await expect(port.read('Board.canvas')).rejects.toMatchObject({
			code: 'INVALID_ARGUMENT',
			details: { reason: 'not_a_note', extension: 'canvas' },
		});
	});

	it('still reports a genuinely absent path as not found, not as the wrong type', async () => {
		const port = reader({ files: [] });

		await expect(port.read('Nope.md')).rejects.toMatchObject({ code: 'NOTE_NOT_FOUND' });
	});
});

describe('the tags search filters on', () => {
	const at = { start: { line: 0, col: 0, offset: 0 }, end: { line: 0, col: 0, offset: 0 } };

	it('are the ones in the properties and the ones in the text, each once', () => {
		// Obsidian's cache keeps the two apart, and most notes are tagged only in their properties.
		const { tags } = structureOf({
			frontmatter: { tags: ['project', '#draft', 'shared'] },
			tags: [
				{ tag: '#shared', position: at },
				{ tag: '#inline', position: at },
			],
		});
		expect(tags).toEqual(['#project', '#draft', '#shared', '#inline']);
	});

	it('read a comma-separated property too', () => {
		expect(structureOf({ frontmatter: { tags: 'project, draft' } }).tags).toEqual(['#project', '#draft']);
	});
});
