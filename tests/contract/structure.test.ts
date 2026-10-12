/**
 * `GET /v1/note/structure?path=` — the shape of a note, and the fields that can be refused.
 *
 * ## What is different here from `GET /v1/note`
 *
 * No `content`, no `mtime`, no `size`. What is *not* different is the snapshot guarantee, and this
 * file proves it the same way the note suite does — a fixture whose cached structure contradicts its
 * bytes — plus one property only this route can show: heading positions are **offsets into the note
 * as it is stored**, so `note.content.slice(offset)` is the heading. An offset computed against a
 * different revision would land in the wrong place, and `docs/write-model.md` addresses sections by
 * heading, so a mislocated offset is a corrupted note rather than a confusing answer.
 *
 * ## The omission path
 *
 * A note with a large frontmatter is a real note, and this is the one field on any of these routes
 * a caller cannot bound by asking for less of something else. So the property map is offered against
 * `max_response_bytes`, and when it does not fit it is **absent** and named — not returned empty, and never
 * returned in part. `{}` means the note has no properties; absent means those were not returned.
 */

import { describe, expect, it } from 'vitest';

import { MAX_BYTES_PER_RESPONSE } from '../../src/core/limits.js';
import { revisionOf } from '../../src/core/vault/revision.js';
import { appWithMockVault, readFailure, readSuccess, readSuccessWithSize } from './fixtures.js';

const ROADMAP = 'Projects/Roadmap.md';

const CONTENT = [
	'---',
	'status: active',
	'owner: gin',
	'tags:',
	'  - project/obsidian',
	'---',
	'',
	'# Goals',
	'',
	'#project/obsidian and #read-path',
	'',
	'## Details',
	'',
	'```',
	'# not a tag, and not a heading',
	'```',
	'',
	'See [[Projects/Research]].',
	'',
].join('\n');

interface StructureBody {
	readonly path: string;
	readonly revision: string;
	readonly frontmatter_present: boolean;
	readonly properties?: Record<string, unknown>;
	readonly tags?: readonly string[];
	readonly headings?: readonly { readonly level: number; readonly text: string; readonly offset: number }[];
	readonly links?: {
		readonly outbound: number;
		readonly inbound: number | null;
		readonly unresolved: number;
		readonly source: string;
	};
	readonly frontmatter_warnings: readonly string[];
}

function vault() {
	return {
		files: [
			{ path: 'Index.md', content: 'Start at [[Projects/Roadmap]].', links: [ROADMAP] },
			{
				path: ROADMAP,
				content: CONTENT,
				links: ['Projects/Research', 'Missing Note'],
				properties: { status: 'cached-and-stale' },
				headings: [{ text: 'Cached Heading', level: 1 }],
				tags: ['#cached-tag'],
			},
			{ path: 'Projects/Research.md', content: '# Research\n\nBack to [[Projects/Roadmap]].', links: [ROADMAP] },
		],
	};
}

describe('GET /v1/note/structure', () => {
	it('reports the shape of the note with no body, no stat values, and no content key', async () => {
		const { app } = appWithMockVault(vault());

		const body = await readSuccess<StructureBody>(await app.request(`/v1/note/structure?path=${encodeURIComponent(ROADMAP)}`));

		expect(Object.keys(body.data).sort()).toEqual([
			'frontmatter_present',
			'frontmatter_warnings',
			'headings',
			'links',
			'path',
			'properties',
			'revision',
			'tags',
		]);
		expect(body.data.revision).toBe(revisionOf(CONTENT));
		expect(body.data.frontmatter_present).toBe(true);
	});

	it('parses structure from the bytes and never from the cache', async () => {
		// The same guarantee `/v1/note` makes, asserted on the route that has no content beside the
		// structure to make it look plausible.
		const { app } = appWithMockVault(vault());

		const body = await readSuccess<StructureBody>(await app.request(`/v1/note/structure?path=${encodeURIComponent(ROADMAP)}`));

		expect(body.data.properties).toEqual({ owner: 'gin', status: 'active', tags: ['project/obsidian'] });
		expect(body.data.headings?.map((heading) => heading.text)).toEqual(['Goals', 'Details']);
		expect(JSON.stringify(body)).not.toContain('cached-and-stale');
		expect(JSON.stringify(body)).not.toContain('Cached Heading');
		expect(JSON.stringify(body)).not.toContain('cached-tag');
	});

	it('reports heading positions that index the stored note', async () => {
		// `offset` is a character offset into the note as stored — frontmatter included — pointing at
		// the first `#`. Slicing the fixture is therefore the assertion: an offset computed against
		// the body, or resolved against the cache, would land somewhere else.
		const { app } = appWithMockVault(vault());

		const body = await readSuccess<StructureBody>(await app.request(`/v1/note/structure?path=${encodeURIComponent(ROADMAP)}`));

		for (const heading of body.data.headings ?? []) {
			const marker = `${'#'.repeat(heading.level)} ${heading.text}`;
			expect(CONTENT.slice(heading.offset, heading.offset + marker.length)).toBe(marker);
		}
		expect(CONTENT.slice(body.data.headings?.[0]?.offset ?? 0).startsWith('# Goals')).toBe(true);
	});

	it('reports inline tags only, and only from the body', async () => {
		// A `tags:` property is a property, not a tag, and a `#tag` inside a fence is neither. The
		// distinction matters: "this note declares the tag" and "this note mentions the tag" are
		// different questions and collapsing them would answer both wrongly.
		const { app } = appWithMockVault(vault());

		const body = await readSuccess<StructureBody>(await app.request(`/v1/note/structure?path=${encodeURIComponent(ROADMAP)}`));

		expect(body.data.tags).toEqual(['project/obsidian', 'read-path']);
		expect(body.data.tags).not.toContain('cached-tag');
	});

	it('reports link counts from the cache-backed index and says so', async () => {
		// The one field in this response the snapshot guarantee does not cover, labelled in the
		// contract so an agent can see exactly what it is owed.
		const { app } = appWithMockVault(vault());

		const body = await readSuccess<StructureBody>(await app.request(`/v1/note/structure?path=${encodeURIComponent(ROADMAP)}`));

		expect(body.data.links).toEqual({ outbound: 1, inbound: 2, unresolved: 1, source: 'metadata_cache' });
	});

	it('reports inbound as null and names it when the walk does not fit', async () => {
		const { app } = appWithMockVault(vault());

		const body = await readSuccess<StructureBody>(
			await app.request(`/v1/note/structure?path=${encodeURIComponent(ROADMAP)}&max_inbound_rows=1`),
		);

		expect(body.data.links?.inbound).toBeNull();
		expect(body.meta.truncated).toBe(true);
		expect(body.meta.omitted).toContainEqual({ path: ROADMAP, reason: 'max_items', relation: 'inbound' });
	});

	it('prices the walk and the page separately', async () => {
		// Before the split one budget served both, so a caller asking for a smaller page also
		// abandoned the walk. This is the assertion that fails if the two are recombined.
		const { app } = appWithMockVault(vault());

		const smallPage = await readSuccess<StructureBody>(
			await app.request(`/v1/note/structure?path=${encodeURIComponent(ROADMAP)}&max_results=1`),
		);
		expect(smallPage.data.links?.inbound).toBe(2);
		expect(smallPage.meta.omitted).toEqual([]);

		const cappedWalk = await readSuccess<StructureBody>(
			await app.request(`/v1/note/structure?path=${encodeURIComponent(ROADMAP)}&max_inbound_rows=1`),
		);
		expect(cappedWalk.data.links?.inbound).toBeNull();
	});

	it('tells a missing properties block apart from an empty one', async () => {
		// Three notes look identical if all you return is an empty map: no block, an empty block, and
		// a block that could not be parsed. `frontmatter_present` separates the first from the rest
		// and `frontmatter_warnings` names the third.
		const { app } = appWithMockVault({
			files: [
				{ path: 'NoBlock.md', content: '# Plain\n' },
				{ path: 'EmptyBlock.md', content: '---\n---\n# Plain\n' },
			],
		});

		const without = await readSuccess<StructureBody>(await app.request('/v1/note/structure?path=NoBlock.md'));
		const empty = await readSuccess<StructureBody>(await app.request('/v1/note/structure?path=EmptyBlock.md'));

		expect(without.data.frontmatter_present).toBe(false);
		expect(without.data.properties).toEqual({});
		expect(empty.data.frontmatter_present).toBe(true);
		expect(empty.data.properties).toEqual({});
		expect(without.meta.omitted).toEqual([]);
		expect(empty.meta.omitted).toEqual([]);
	});

	it('declares an unterminated properties block rather than swallowing the note', async () => {
		// `readProperties` refuses to treat an unclosed block as properties and refuses to treat it as
		// a clean note. The whole note becomes the body and the warning says why — the agent gets a
		// declared reason instead of a silently wrong property map.
		const { app } = appWithMockVault({ files: [{ path: ROADMAP, content: '---\nstatus: active\n\n# Goals\n' }] });

		const body = await readSuccess<StructureBody>(await app.request(`/v1/note/structure?path=${encodeURIComponent(ROADMAP)}`));

		expect(body.data.frontmatter_present).toBe(false);
		expect(body.data.frontmatter_warnings).toEqual(['unterminated']);
		expect(body.data.properties).toEqual({});
		expect(body.data.headings).toBeDefined();
		expect(body.meta.warnings.join(' ')).toContain('never closed');
	});

	it('nulls a property JSON cannot represent and counts it', async () => {
		// `js-yaml` builds a `Date` for `2024-01-01`. `JSON.stringify` would render it as an ISO
		// string the author never wrote — the silent coercion the boundary narrowers exist to
		// prevent — so it is null, and `meta.warnings` says how many were.
		const { app } = appWithMockVault({
			files: [{ path: ROADMAP, content: '---\ncreated: 2024-01-01\nstatus: active\n---\n# Goals\n' }],
		});

		const body = await readSuccess<StructureBody>(await app.request(`/v1/note/structure?path=${encodeURIComponent(ROADMAP)}`));

		expect(body.data.properties).toEqual({ created: null, status: 'active' });
		expect(body.meta.warnings.join(' ')).toContain('could not be represented as JSON');
	});

	it('omits the property map whole rather than returning part of it', async () => {
		const wide = Array.from({ length: 40 }, (_, index) => `key_${String(index)}: value_${String(index)}`).join('\n');
		const { app } = appWithMockVault({
			files: [{ path: ROADMAP, content: `---\n${wide}\n---\n# Goals\n` }],
		});

		const { body, bytes } = await readSuccessWithSize<StructureBody>(
			await app.request(`/v1/note/structure?path=${encodeURIComponent(ROADMAP)}&max_response_bytes=200`),
		);

		expect(Object.keys(body.data)).not.toContain('properties');
		expect(body.meta.truncated).toBe(true);
		expect(body.meta.omitted).toContainEqual({ path: ROADMAP, reason: 'max_bytes', relation: 'properties' });
		// Not `toBeLessThanOrEqual(200)`: `max_response_bytes` bounds the *payload*, and this
		// number is the whole response including the envelope that reports it. What it must be
		// is the truth — `docs/audit-repository.md` R-006, and the omission above is the
		// evidence that the ceiling did bound the payload.
		expect(body.meta.returned_bytes).toBe(bytes);
		// Everything that did fit is still there: one refusal must not empty the response.
		expect(body.data.headings).toEqual([expect.objectContaining({ text: 'Goals' })]);
	});

	it('declares its truncation metadata and reports what it spent', async () => {
		const { app } = appWithMockVault(vault());

		const body = await readSuccess<StructureBody>(await app.request(`/v1/note/structure?path=${encodeURIComponent(ROADMAP)}`));

		expect(body.meta.truncated).toBe(false);
		expect(body.meta.omitted).toEqual([]);
		expect(body.meta.budget?.requested_bytes).toBe(MAX_BYTES_PER_RESPONSE);
		expect(body.meta.budget?.returned_bytes).toBe(body.meta.returned_bytes ?? 0);
		expect('next_cursor' in body.meta).toBe(false);
	});

	it('refuses a note that is not there, a bad path, and a missing one', async () => {
		const { app } = appWithMockVault(vault());

		await readFailure(
			await app.request('/v1/note/structure?path=Projects%2FGone.md'),
			404,
			'NOTE_NOT_FOUND',
		);
		await readFailure(
			await app.request('/v1/note/structure?path=%2Fetc%2Fpasswd'),
			400,
			'INVALID_PATH',
		);
		const missing = await readFailure(await app.request('/v1/note/structure'), 400, 'INVALID_ARGUMENT');
		expect(missing.error.recovery?.parameters).toMatchObject({ fields: ['path'] });
	});

	it('refuses a budget above the published ceiling and a disabled listener', async () => {
		const { app } = appWithMockVault(vault());

		await readFailure(
			await app.request(`/v1/note/structure?path=${encodeURIComponent(ROADMAP)}&max_response_bytes=${String(MAX_BYTES_PER_RESPONSE + 1)}`),
			413,
			'RESULT_LIMIT_EXCEEDED',
		);

		const { app: off } = appWithMockVault(vault(), { transport: { enabled: () => false } });
		await readFailure(
			await off.request(`/v1/note/structure?path=${encodeURIComponent(ROADMAP)}`),
			503,
			'TRANSPORT_DISABLED',
		);
	});
});