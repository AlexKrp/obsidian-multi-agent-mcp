import { describe, expect, it } from 'vitest';

import { nfcNormalise, normalizeVaultPath } from '../../src/core/vault/paths.js';
import { revisionOf } from '../../src/core/vault/revision.js';
import { createMockApp, type MockApp, type MockFile } from '../mocks/obsidian.js';

/**
 * The mock harness, exercised on the scenarios it exists to express.
 *
 * `docs/internal/testing.md` promises that route and tool tests run against a mock `App`,
 * and warns that the reference project shipped a complete one that no test ever
 * imported while every route went untested — a harness nobody uses reads as
 * coverage it does not provide. These are the assertions that make it coverage,
 * and each one names the production behaviour it is preparing a test for. There
 * is no route yet (the ports land with T11), so what is asserted here is the
 * *expressibility* of a scenario that would otherwise be untestable, not the
 * behaviour of an endpoint.
 *
 * Nothing in this file imports `obsidian`. The harness does, with `import type`
 * only, because the package ships no runtime.
 */

/** The one file a scenario needs, or a loud failure rather than a null deref. */
function mustFind(app: MockApp, path: string): MockFile {
	const file = app.vault.getFileByPath(path);
	if (file === null) {
		throw new Error(`the fixture does not declare ${path}`);
	}
	return file;
}

describe('the mock answers lookups the way a route addresses a note', () => {
	it('finds a note by the path the policy normalises to, and misses a note it does not hold', () => {
		// A route cannot answer `NOTE_NOT_FOUND` unless the vault says "no" rather
		// than throwing, so the miss is asserted through the real path policy: the
		// request path is normalised first, and the normalised string is what the
		// vault is asked for.
		const app = createMockApp({ files: [{ path: 'Projects/Alpha.md', content: '# Alpha\n' }] });

		expect(app.vault.getFileByPath(normalizeVaultPath('Projects/Alpha.md', nfcNormalise))).not.toBeNull();
		expect(app.vault.getFileByPath(normalizeVaultPath('Projects/Missing.md', nfcNormalise))).toBeNull();
		expect(app.vault.getFileByPath('/etc/passwd')).toBeNull();
	});

	it('refuses a fixture path the vault could never hold', () => {
		// A fixture is test data, but a fixture that builds a vault the path policy
		// forbids would let a route test pass against a note no agent can address.
		expect(() => createMockApp({ files: [{ path: '../Outside.md' }] })).toThrow(
			/is not a plain vault-relative path/,
		);
		expect(() => createMockApp({ files: [{ path: '.obsidian/plugins/data.json' }] })).toThrow(
			/is not a plain vault-relative path/,
		);
	});
});

describe('the mock can express a torn read', () => {
	const APP = createMockApp({
		files: [
			{
				path: 'Projects/Alpha.md',
				// The bytes the vault will actually hand over.
				content: '---\nstatus: active\n---\n\n# Alpha\n',
				// What the index still believes, from before the edit.
				properties: { status: 'draft' },
			},
		],
	});

	it('reports content that disagrees with the cache for the same file', async () => {
		// docs/internal/concurrency.md guarantees that content and structure in one response
		// come from the same revision. This fixture is that guarantee violated, and
		// it is only reachable because the harness lets the two halves disagree — a
		// mock whose cache is derived from its content could never express it, which
		// is why deriving would be the wrong kind of clever.
		const file = mustFind(APP, 'Projects/Alpha.md');

		expect(APP.metadataCache.getFileCache(file)?.frontmatter?.['status']).toBe('draft');
		expect(await APP.vault.cachedRead(file)).toContain('status: active');
	});

	it('hands back a different revision when the file changes between two reads', async () => {
		// The other half of the same hazard: the cache read and the content read are
		// not atomic, so a file can move underneath a scan. A route that derives
		// structure from the cache and content from the disk read would return two
		// revisions of one note and call the response self-consistent.
		const app = createMockApp({
			files: [
				{
					path: 'Projects/Alpha.md',
					content: '# Alpha\n\nfirst\n',
					contentAfterFirstRead: '# Alpha\n\nsecond\n',
					properties: { status: 'draft' },
				},
			],
		});
		const file = mustFind(app, 'Projects/Alpha.md');

		const before = await app.vault.cachedRead(file);
		const after = await app.vault.cachedRead(file);

		expect(revisionOf(before)).not.toBe(revisionOf(after));
		expect(app.reads.total).toBe(2);
		// The cache did not move with the bytes, which is the whole hazard: it is
		// eventually consistent, and a revision is therefore never derived from it.
		expect(app.metadataCache.getFileCache(file)?.frontmatter?.['status']).toBe('draft');
	});
});

describe('the mock distinguishes an empty note from an unindexed one', () => {
	it('returns null for a file the cache holds no entry for, rather than throwing', () => {
		// docs/internal/testing.md lists "a cache miss returning null metadata, surfaced
		// rather than swallowed". Surfacing it needs a null the caller can see; a
		// mock that threw here would test the harness's own error handling instead of
		// the route's `not_cached` omission.
		const app = createMockApp({
			files: [
				{ path: 'Indexed.md', properties: { status: 'draft' } },
				{ path: 'Unindexed.md', content: '# Unindexed\n', cached: false },
			],
		});

		expect(app.metadataCache.getFileCache(mustFind(app, 'Unindexed.md'))).toBeNull();
		expect(app.metadataCache.getCache('Unindexed.md')).toBeNull();
		expect(app.metadataCache.getFileCache(mustFind(app, 'Indexed.md'))).not.toBeNull();
	});

	it('reports a present but empty cache, with positions taken from the content', () => {
		// An empty cache and a missing one are different states, and a context
		// response that quotes a byte range has to quote the right one — so a
		// declared heading resolves against the declared bytes rather than against a
		// guess about where a heading usually is. The harness locates the literal
		// text, so the position is where `Alpha` starts rather than where the `#` is.
		const app = createMockApp({
			files: [
				{
					path: 'Note.md',
					content: '# Alpha\n\nBody.\n',
					headings: [{ text: 'Alpha', level: 1 }],
					tags: ['#project'],
				},
			],
		});
		const cache = app.metadataCache.getFileCache(mustFind(app, 'Note.md'));

		expect(cache).not.toBeNull();
		expect(cache?.tags?.map((tag) => tag.tag)).toEqual(['#project']);
		expect(cache?.headings?.map((heading) => heading.position.start)).toEqual([
			{ line: 0, col: 2, offset: 2 },
		]);
		expect(cache?.frontmatter).toBeUndefined();
	});

	it('collapses an unmatched position to the start of the file instead of guessing', () => {
		// The documented limitation, asserted so it cannot quietly become a
		// plausible-looking offset. A cache entry whose text is not in the content is a
		// fixture mistake, and 0,0,0 says so where an invented offset would not.
		const app = createMockApp({
			files: [{ path: 'Note.md', content: 'Body only.\n', headings: [{ text: 'Absent', level: 2 }] }],
		});

		expect(
			app.metadataCache.getFileCache(mustFind(app, 'Note.md'))?.headings?.[0]?.position.start,
		).toEqual({ line: 0, col: 0, offset: 0 });
	});
});

describe('the mock measures reads instead of guessing at them', () => {
	it('charges one unit per read, none for a cache read, and records which path was used', async () => {
		// `meta.scan.files_read` and the file-read budget are both derived from this
		// count, and docs/internal/concurrency.md is explicit that the metadata cache is
		// in-memory while a read is not. A test that inferred the count from a rate
		// limiter would be asserting the limiter, not the scan; and a harness that
		// did not record *which* path was taken could not catch a write path quietly
		// reading through the cache.
		const app = createMockApp({
			files: [
				{ path: 'Alpha.md', content: 'alpha\n' },
				{ path: 'Beta.md', content: 'beta\n' },
			],
		});
		const alpha = mustFind(app, 'Alpha.md');

		await app.vault.cachedRead(alpha);
		await app.vault.cachedRead(alpha);
		app.metadataCache.getFileCache(alpha);
		await app.vault.read(alpha);

		expect(app.reads.total).toBe(3);
		expect(app.reads.calls).toEqual([
			{ path: 'Alpha.md', via: 'cachedRead' },
			{ path: 'Alpha.md', via: 'cachedRead' },
			{ path: 'Alpha.md', via: 'read' },
		]);
		expect(app.reads.callsFor('Beta.md')).toEqual([]);
	});

	it('starts a fresh scenario on reset', async () => {
		const app = createMockApp({ files: [{ path: 'Alpha.md', content: 'alpha\n' }] });

		await app.vault.cachedRead(mustFind(app, 'Alpha.md'));
		app.reads.failNext('Alpha.md');
		app.reads.reset();

		expect(app.reads.total).toBe(0);
		// The injected failure went with the counter, so the next read is a real one.
		await expect(app.vault.cachedRead(mustFind(app, 'Alpha.md'))).resolves.toBe('alpha\n');
	});
});

describe('the mock can fail a read mid-scan', () => {
	it('rejects with the declared message and still charges the read', async () => {
		// A scan that hits an unreadable file has to stop, report what it already
		// has, and name the file it could not read. Two things have to be true for
		// that to be testable: the failure must reach the caller as an error rather
		// than an empty string, and the attempt must still be counted, because
		// docs/internal/concurrency.md spends the unit before the read.
		const app = createMockApp({
			files: [
				{ path: 'Readable.md', content: 'readable\n' },
				{ path: 'Unreadable.md', content: 'unreadable\n', readError: 'EIO: i/o failure' },
			],
		});

		await expect(app.vault.cachedRead(mustFind(app, 'Unreadable.md'))).rejects.toThrow('EIO: i/o failure');
		expect(app.reads.callsFor('Unreadable.md')).toEqual([{ path: 'Unreadable.md', via: 'cachedRead' }]);
		expect(app.reads.total).toBe(1);
	});

	it('injects a single failure and then reads normally', async () => {
		// The deadline case: one scan aborts on a file, the next one gets through.
		// A fixture cannot express "the fourth read fails", so the ledger can.
		const app = createMockApp({ files: [{ path: 'Alpha.md', content: 'alpha\n' }] });
		const file = mustFind(app, 'Alpha.md');

		app.reads.failNext('Alpha.md', 'deadline exceeded');

		await expect(app.vault.cachedRead(file)).rejects.toThrow('deadline exceeded');
		await expect(app.vault.cachedRead(file)).resolves.toBe('alpha\n');
		expect(app.reads.total).toBe(2);
	});

	it('names the path in the message it invents', async () => {
		const app = createMockApp({ files: [{ path: 'Alpha.md', content: 'alpha\n' }] });

		app.reads.failAlways('Alpha.md');

		await expect(app.vault.cachedRead(mustFind(app, 'Alpha.md'))).rejects.toThrow(/Alpha\.md/);
	});
});

describe('the mock keeps the link graph live', () => {
	const APP = createMockApp({
		files: [
			{ path: 'Alpha.md', links: ['Beta', 'Notes/Gamma', 'Nowhere'] },
			{ path: 'Beta.md' },
			{ path: 'Notes/Gamma.md' },
		],
	});

	it('splits declared links into resolved and unresolved', () => {
		// `GET /v1/note/links` has to say which direction a link points and whether
		// it resolves at all. A link the caller cannot follow is a different fact from
		// one it can, so the two tables are derived from the same declared links
		// rather than left for a test to state twice.
		expect(APP.metadataCache.resolvedLinks).toEqual({
			'Alpha.md': { 'Beta.md': 1, 'Notes/Gamma.md': 1 },
		});
		expect(APP.metadataCache.unresolvedLinks).toEqual({ 'Alpha.md': { Nowhere: 1 } });
		expect(APP.metadataCache.getFirstLinkpathDest('Beta', 'Alpha.md')?.path).toBe('Beta.md');
		expect(APP.metadataCache.getFirstLinkpathDest('Nowhere', 'Alpha.md')).toBeNull();
	});

	it('hands out the live object, not a copy', () => {
		// docs/internal/concurrency.md requires the link tables to be snapshotted before they
		// are iterated, because the real ones are live and Obsidian mutates them
		// during a traversal. That rule is only enforceable against a live object: a
		// mock that handed out a clone would make the whole snapshot requirement
		// unreachable, and the bug it protects against untestable.
		const live = APP.metadataCache.resolvedLinks;

		APP.metadataCache.resolvedLinks['Beta.md'] = { 'Alpha.md': 1 };

		expect(live['Beta.md']).toEqual({ 'Alpha.md': 1 });
		expect(APP.metadataCache.resolvedLinks['Beta.md']).toEqual({ 'Alpha.md': 1 });
	});
});

describe('the mock keeps the vault self-consistent', () => {
	it('lists files in declaration order and derives the folders their paths imply', () => {
		// `getFiles()` order IS asserted, and deliberately: the search pre-filter
		// enumerates candidates and a deterministic listing is what makes a result
		// order reproducible. `children` order is not, because Obsidian does not
		// promise one.
		// A path-prefix pre-filter narrows candidates before anything is read, so a
		// vault whose listing and folder tree disagree would make that filter — the
		// single highest-value control in docs/internal/concurrency.md — testable and wrong
		// at the same time.
		const app = createMockApp({
			name: 'agent-vault',
			files: [
				{ path: 'Alpha.md', content: 'alpha\n' },
				{ path: 'Notes/Beta.md', content: 'beta\n' },
				{ path: 'Notes/Deep/Gamma.md', content: 'gamma\n' },
			],
		});

		expect(app.vault.getName()).toBe('agent-vault');
		expect(app.vault.getFiles().map((file) => file.path)).toEqual([
			'Alpha.md',
			'Notes/Beta.md',
			'Notes/Deep/Gamma.md',
		]);
		expect(app.vault.getRoot().isRoot()).toBe(true);
		// `children` hold full vault-relative paths, as `TAbstractFile.path` does in
		// Obsidian — a child is addressed by its own path, not by one relative to its
		// parent.
		expect(app.vault.getFolderByPath('Notes/Deep')?.children.map((child) => child.path)).toEqual([
			'Notes/Deep/Gamma.md',
		]);
		// `TFolder.children` is one array of both kinds, and Obsidian does not
		// document an order for it — `obsidian.d.ts` declares the property and
		// nothing else. Asserting an order here would pin the harness to a guess
		// and fail intermittently as the tree grows, which is exactly what happened.
		// What matters is the membership and that both kinds appear together, so
		// that is what is asserted.
		expect(
			app.vault.getFolderByPath('Notes')?.children.map((child) => child.name).sort(),
		).toEqual(['Beta.md', 'Deep']);
		expect(app.vault.getAbstractFileByPath('Notes')?.path).toBe('Notes');
		expect(app.vault.getAbstractFileByPath('Nowhere')).toBeNull();
	});

	it('keeps the cache-backed pre-filter distinguishable from the content read', () => {
		// A pre-filter runs on `mtime` before any read happens, so the mtime has to
		// be real, distinct, and stable. Two files sharing one, or a fixture whose
		// mtime moved between runs, would make "changed very recently" untestable.
		const app = createMockApp({
			files: [{ path: 'Alpha.md', mtime: 1_700_000_000_000 }, { path: 'Beta.md' }],
		});

		const alpha = mustFind(app, 'Alpha.md');
		const beta = mustFind(app, 'Beta.md');

		expect(alpha.stat.mtime).toBe(1_700_000_000_000);
		expect(beta.stat.mtime).toBeGreaterThan(alpha.stat.mtime);
		expect(app.reads.total).toBe(0);
	});
});

describe('the mock is writable through frontmatter, not silently inert', () => {
	it('persists a property change into the note and into the cached properties', async () => {
		// Phase 4's property write goes through `processFrontMatter`. If the harness
		// merely had the method, a write test could assert that a property changed
		// and pass against a callback whose argument was thrown away — the exact
		// shape of defect the harness exists to prevent. Asserting on the parsed
		// value rather than the YAML layout, because the layout is Obsidian's.
		const app = createMockApp({
			files: [
				{ path: 'Alpha.md', content: '# Alpha\n', properties: { status: 'draft' } },
			],
		});
		const file = mustFind(app, 'Alpha.md');

		await app.fileManager.processFrontMatter(file, (frontmatter) => {
			frontmatter['status'] = 'active';
		});

		const content = await app.vault.cachedRead(file);
		expect(content).toContain('status: active');
		expect(content).toContain('# Alpha');
		expect(revisionOf(content)).not.toBe(revisionOf('# Alpha\n'));
		expect(app.metadataCache.getFileCache(file)?.frontmatter?.['status']).toBe('active');
	});
});