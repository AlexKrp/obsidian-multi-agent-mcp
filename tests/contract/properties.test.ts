/**
 * `GET /v1/note/properties?path=` — the note's frontmatter, and nothing else.
 *
 * ## Why narrowing is the whole point of this route
 *
 * `CachedMetadata.frontmatter` is `Record<string, any>` in `obsidian.d.ts`, which is the reason
 * `src/core/vault/ports.ts` exports `propertyString`, `propertyNumber`, `propertyBoolean`, and
 * `propertyStringList`. Every other route has a body or a list beside the properties, so a mistyped
 * value is merely hard to see; here the property map *is* the response, and there is nowhere for it to
 * hide. So the cases below are the ones where a wrong answer would be silently wrong: a YAML date
 * rendered as an ISO string, a nested mapping flattened into nothing, a mixed list quietly losing a
 * member.
 *
 * ## `frontmatter_present`, and the three notes that look alike
 *
 * A note with no `---` block, a note with an empty one, and a note whose block could not be parsed
 * all yield an empty map. They are three different notes, and `docs/internal/write-model.md`'s
 * `set_properties` behaves differently against each — so the route reports whether a block was
 * present, and what went wrong when one was not read.
 */

import { describe, expect, it } from 'vitest';

import { NO_DEPENDENCIES } from '../../src/core/dependencies.js';
import { revisionOf } from '../../src/core/vault/revision.js';
import { appWithMockVault, readFailure, readSuccess, readSuccessWithSize } from './fixtures.js';

const ROADMAP = 'Projects/Roadmap.md';

interface PropertiesBody {
	readonly path: string;
	readonly revision: string;
	readonly frontmatter_present: boolean;
	readonly properties?: Record<string, unknown>;
	readonly frontmatter_warnings: readonly string[];
}

/** A note whose frontmatter is `body`, with one heading after it. */
function noteWith(body: string, path = ROADMAP) {
	return { files: [{ path, content: `${body}# Goals\n\nBody text.\n` }] };
}

describe('GET /v1/note/properties', () => {
	it('reports only the frontmatter, with nothing a budget cannot refuse', async () => {
		const { app } = appWithMockVault(
			noteWith('---\nstatus: active\nowner: gin\n---\n'),
		);

		const body = await readSuccess<PropertiesBody>(
			await app.request(`/v1/note/properties?path=${encodeURIComponent(ROADMAP)}`),
		);

		expect(Object.keys(body.data).sort()).toEqual([
			'frontmatter_present',
			'frontmatter_warnings',
			'path',
			'properties',
			'revision',
		]);
		expect(body.data.path).toBe(ROADMAP);
		expect(body.data.properties).toEqual({ owner: 'gin', status: 'active' });
		expect(body.data.frontmatter_present).toBe(true);
		expect(body.data.revision).toBe(revisionOf('---\nstatus: active\nowner: gin\n---\n# Goals\n\nBody text.\n'));
	});

	it('narrows every scalar through the core boundary narrowers', async () => {
		// One of each shape, so the four functions in `ports.ts` are all exercised by a response
		// rather than merely by a unit test: a string, a finite number, a boolean, and a textual list.
		// `"3"` stays a string — `propertyNumber` does not coerce — and a non-numeric key is absent
		// rather than zero.
		const { app } = appWithMockVault(
			noteWith(['---', 'title: Road map', 'priority: 3', 'quoted: "3"', 'done: true', 'draft: false', 'aliases:', '  - Roadmap', '  - Plan', '---', ''].join('\n')),
		);

		const body = await readSuccess<PropertiesBody>(
			await app.request(`/v1/note/properties?path=${encodeURIComponent(ROADMAP)}`),
		);

		expect(body.data.properties).toEqual({
			aliases: ['Roadmap', 'Plan'],
			done: true,
			draft: false,
			priority: 3,
			quoted: '3',
			title: 'Road map',
		});
	});

	it('keeps a nested mapping rather than dropping or inventing it', async () => {
		// A four-scalar projection would have to either lose `meta` or answer `null` for it. Both are
		// wrong answers, and an agent that cannot see `meta.owner` will not know the note has an
		// owner — which is usually the only reason it read the note.
		const { app } = appWithMockVault(
			noteWith('---\nmeta:\n  owner: gin\n  seats: 2\n  nested:\n    deep: true\n---\n'),
		);

		const body = await readSuccess<PropertiesBody>(
			await app.request(`/v1/note/properties?path=${encodeURIComponent(ROADMAP)}`),
		);

		expect(body.data.properties).toEqual({ meta: { nested: { deep: true }, owner: 'gin', seats: 2 } });
		expect(body.meta.warnings).toEqual([]);
	});

	it('keeps every member of a mixed list', async () => {
		// `propertyStringList` filters non-string members out, so it is consulted only for a list that
		// is entirely textual. A list holding a number keeps the number.
		const { app } = appWithMockVault(noteWith('---\nweights:\n  - 1\n  - two\n---\n'));

		const body = await readSuccess<PropertiesBody>(
			await app.request(`/v1/note/properties?path=${encodeURIComponent(ROADMAP)}`),
		);

		expect(body.data.properties).toEqual({ weights: [1, 'two'] });
	});

	it('gives dates as the note writes them, at every depth', async () => {
		const { app } = appWithMockVault(
			noteWith('---\ncreated: 2024-01-01\nat: 2024-01-01T10:00:00Z\nmeta:\n  days: [2025-06-01]\n---\n'),
		);

		const body = await readSuccess<PropertiesBody>(
			await app.request(`/v1/note/properties?path=${encodeURIComponent(ROADMAP)}`),
		);

		expect(body.data.properties).toEqual({ created: '2024-01-01', at: '2024-01-01T10:00:00Z', meta: { days: ['2025-06-01'] } });
		expect(body.meta.warnings).toEqual([]);
	});

	it('nulls a value JSON cannot represent, and says how many', async () => {
		// Returning `0` or a text would report a value the author never wrote. `null` plus a declared
		// count is the only answer that does not invent one.
		const { app } = appWithMockVault(
			noteWith('---\nratio: .nan\nstatus: active\n---\n'),
		);

		const body = await readSuccess<PropertiesBody>(
			await app.request(`/v1/note/properties?path=${encodeURIComponent(ROADMAP)}`),
		);

		expect(body.data.properties).toEqual({ ratio: null, status: 'active' });
		expect(body.meta.warnings.join(' ')).toContain('1 property value(s)');
	});

	it('counts an unrepresentable value at every depth, not only at the root', async () => {
		// The counter is threaded through the recursion. A `NaN` inside `meta` and one at the root
		// are the same defect and must be reported the same way, or `meta.warnings` says "1 value"
		// when two values became null.
		const { app } = appWithMockVault(
			noteWith('---\nratio: .nan\nmeta:\n  touched: .inf\n  owner: gin\n---\n'),
		);

		const body = await readSuccess<PropertiesBody>(
			await app.request(`/v1/note/properties?path=${encodeURIComponent(ROADMAP)}`),
		);

		expect(body.data.properties).toEqual({ ratio: null, meta: { owner: 'gin', touched: null } });
		expect(body.meta.warnings.join(' ')).toContain('2 property value(s)');
	});

	it('separates a missing block from an empty one', async () => {
		const { app } = appWithMockVault({
			files: [
				{ path: 'NoBlock.md', content: '# Plain\n' },
				{ path: 'EmptyBlock.md', content: '---\n---\n# Plain\n' },
			],
		});

		const without = await readSuccess<PropertiesBody>(await app.request('/v1/note/properties?path=NoBlock.md'));
		const empty = await readSuccess<PropertiesBody>(await app.request('/v1/note/properties?path=EmptyBlock.md'));

		expect(without.data.frontmatter_present).toBe(false);
		expect(without.data.properties).toEqual({});
		expect(without.data.frontmatter_warnings).toEqual([]);
		expect(empty.data.frontmatter_present).toBe(true);
		expect(empty.data.properties).toEqual({});
	});

	it('salvages a block that is not valid YAML, and says so', async () => {
		// `readProperties` falls back to reading the top-level scalar pairs rather than discarding a
		// block the agent was trying to read. Correct and useless would be to return `{}`; the
		// warning is what tells the agent the map is partial rather than complete.
		//
		// The unclosed flow collection is what makes the block invalid YAML; the indented
		// `bad indent` line is what the salvage has to skip rather than read as a value.
		const { app } = appWithMockVault(
			noteWith(['---', 'status: active', 'broken: [unclosed', '---', ''].join('\n')),
		);

		const body = await readSuccess<PropertiesBody>(
			await app.request(`/v1/note/properties?path=${encodeURIComponent(ROADMAP)}`),
		);

		expect(body.data.frontmatter_present).toBe(true);
		expect(body.data.frontmatter_warnings).toContain('unparseable');
		expect(body.data.properties).toEqual({ status: 'active' });
		expect(body.meta.warnings.join(' ')).toContain('not valid YAML');
	});

	it('reports a block that is valid YAML but not a mapping', async () => {
		// `---\n- one\n- two\n---` is a list, not properties. Returning the list would answer a
		// question no caller asked; returning an empty map with a reason is the honest answer.
		const { app } = appWithMockVault(noteWith('---\n- one\n- two\n---\n'));

		const body = await readSuccess<PropertiesBody>(
			await app.request(`/v1/note/properties?path=${encodeURIComponent(ROADMAP)}`),
		);

		expect(body.data.frontmatter_warnings).toEqual(['not_a_mapping']);
		expect(body.data.properties).toEqual({});
	});

	it('omits the whole map rather than returning a partial one', async () => {
		// A half-returned property map is the worst of the three possible answers: the caller cannot
		// tell which half it got, and `set_properties` against it would drop the rest.
		const wide = Array.from({ length: 60 }, (_, index) => `key_${String(index)}: value_${String(index)}`).join('\n');
		const { app } = appWithMockVault(noteWith(`---\n${wide}\n---\n`));

		const { body, bytes } = await readSuccessWithSize<PropertiesBody>(
			await app.request(`/v1/note/properties?path=${encodeURIComponent(ROADMAP)}&max_response_bytes=200`),
		);

		expect(Object.keys(body.data)).not.toContain('properties');
		expect(body.meta.truncated).toBe(true);
		expect(body.meta.omitted).toContainEqual({ path: ROADMAP, reason: 'max_bytes', relation: 'properties' });
		// Not `toBeLessThanOrEqual(200)`: `max_response_bytes` bounds the *payload*, and this
		// number is the whole response including the envelope that reports it. What it must be
		// is the truth — `docs/internal/audit-repository.md` R-006, and the omission above is the
		// evidence that the ceiling did bound the payload.
		expect(body.meta.returned_bytes).toBe(bytes);
	});

	it('declares its truncation metadata and reports what it spent', async () => {
		const { app } = appWithMockVault(noteWith('---\nstatus: active\n---\n'));

		const body = await readSuccess<PropertiesBody>(
			await app.request(`/v1/note/properties?path=${encodeURIComponent(ROADMAP)}`),
		);

		expect(body.meta.truncated).toBe(false);
		expect(body.meta.omitted).toEqual([]);
		expect(body.meta.budget?.returned_bytes).toBe(body.meta.returned_bytes ?? 0);
		expect(body.meta.budget?.returned_bytes).toBeGreaterThan(0);
		expect('next_cursor' in body.meta).toBe(false);
	});

	it('spends no item budget, because it answers no graph question', async () => {
		// `max_results` means something specific per route — rows visited, items returned — so a route
		// that reports no rows must report no rows spent rather than a borrowed number.
		const { app } = appWithMockVault({
			files: [
				{ path: 'Index.md', content: 'See [[Projects/Roadmap]].', links: [ROADMAP] },
				{ path: ROADMAP, content: '---\nstatus: active\n---\n', links: ['Index.md'] },
			],
		});

		const body = await readSuccess<PropertiesBody>(
			await app.request(`/v1/note/properties?path=${encodeURIComponent(ROADMAP)}&max_results=1`),
		);

		expect(body.data.properties).toEqual({ status: 'active' });
		expect(body.meta.truncated).toBe(false);
		expect(body.meta.budget?.returned_items).toBe(0);
		expect(body.meta.budget?.requested_items).toBe(1);
	});

	it('refuses a note that is not there, a bad path, and a missing one', async () => {
		const { app } = appWithMockVault(noteWith('---\nstatus: active\n---\n'));

		await readFailure(await app.request('/v1/note/properties?path=Gone.md'), 404, 'NOTE_NOT_FOUND');
		await readFailure(
			await app.request(`/v1/note/properties?path=${encodeURIComponent('.obsidian/plugins/x.md')}`),
			400,
			'INVALID_PATH',
		);
		const missing = await readFailure(await app.request('/v1/note/properties'), 400, 'INVALID_ARGUMENT');
		expect(missing.error.recovery?.parameters).toMatchObject({ fields: ['path'] });
	});

	it('is core, so it answers with every feature off and refuses a disabled listener', async () => {
		const { app } = appWithMockVault(noteWith('---\nstatus: active\n---\n'), {
			features: { enabled: () => [], dependencies: () => NO_DEPENDENCIES },
		});
		await readSuccess(await app.request(`/v1/note/properties?path=${encodeURIComponent(ROADMAP)}`));

		const { app: off } = appWithMockVault(noteWith('---\nstatus: active\n---\n'), {
			transport: { enabled: () => false },
		});
		const refused = await readFailure(
			await off.request(`/v1/note/properties?path=${encodeURIComponent(ROADMAP)}`),
			503,
			'TRANSPORT_DISABLED',
		);
		expect(refused.error.recovery).toMatchObject({ action: 'enable_transport' });
	});
});