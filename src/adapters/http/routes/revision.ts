/**
 * `GET /v1/revision?path=` — the cheapest precondition probe there is.
 *
 * ## Why this route is not `GET /v1/note` with a smaller `include`
 *
 * Two reasons, and the second is the important one.
 *
 * 1. **It does not parse.** Nothing in `parseNote` runs here. A hundred-byte YAML block, a fenced
 *    code block, and a thousand headings are all skipped, so probing a vault costs one hash rather
 *    than a parse per note. That matters because the probe is what a swarm does *before* every
 *    write: `docs/internal/concurrency.md` requires a write to carry an `expected_revision`, so somebody has
 *    to be able to ask "what is it now?" cheaply and often.
 * 2. **It does not read the graph.** No `linkSnapshot`, no inbound walk, no item budget spent. The
 *    link index is the one part of a note read that is not O(bytes of the note), and a
 *    precondition probe has no use for it.
 *
 * `tests/contract/revision.test.ts` proves the first against the mock's read ledger: exactly one
 * `cachedRead` of that path, no other path read, and no structural field in the response.
 *
 * ## The revision is a content hash, never a timestamp
 *
 * `revisionOf(content)` over the bytes just read. Not `mtime`, not `size`, not the metadata cache.
 * `src/core/vault/revision.ts` states why: "the cache is eventually consistent, and an agent must
 * see its own writes. A read-your-writes failure is a correctness bug, not a caching nuance." And
 * `docs/internal/api-contract.md`, "Note reads": "`revision` is a content hash, not a cache or timestamp
 * value, so it is a valid write precondition."
 *
 * `mtime` and `size` are reported beside it because callers display them, and `ports.ts` is
 * explicit that they are "for reporting and for coarse pre-filtering" and "never a write
 * precondition". Nothing in this repository compares them.
 *
 * ## `success`, not `successContent`
 *
 * Four fields whose size does not depend on the vault: a 71-character revision, an integer, an
 * integer, and a path. Nothing here can be truncated by a budget, so there is no `max_response_bytes` and no
 * `truncated`. Declaring `truncated: false` would be a field that can never vary, and a field that
 * cannot vary teaches an agent to read it without checking whether it was there —
 * `src/core/envelope.ts` says so, and `tests/contract/capabilities.test.ts` proves the other half.
 *
 * ## Declared scopes — REPORTED as an inference
 *
 * No document names a scope for this route. `vault:read` is the honest one because the revision is
 * a hash **of the content**, so serving it is serving a function of content the caller would need
 * `vault:read` to receive directly. Declaring a narrower scope would let a credential learn a
 * content fingerprint of every note in the vault while holding nothing else — and a fingerprint is
 * enough to detect an edit, which is most of what a write precondition is for.
 *
 * Enforced as well as declared: `routeRequirement('vault:read')` rather than the scope-less
 * `coreRouteRequirement()`, so the published contract and the check chain agree.
 *
 * ## Declared error responses
 *
 * 400 `INVALID_PATH`, 404 `NOTE_NOT_FOUND`, 503 `TRANSPORT_DISABLED`, 500 `INTERNAL_ERROR`.
 */
import { createRoute, z } from '@hono/zod-openapi';

import { scopeExtension } from '../../../core/auth/scopes.js';
import { success } from '../../../core/envelope.js';
import { requireVault, type ResolvedAppServices } from '../app.js';
import { errorRefusal, jsonBody, successEnvelope, SESSION_REFUSALS } from '../schema.js';
import { admitVaultRead } from './search-runtime.js';
import { guardFor, routeRequirement, type RouteMount } from './mount.js';
import { pathQuerySchema, resolveNotePath, revisionProbeOf } from './note-read.js';

/* ------------------------------------------------------------------------- *
 * Schema
 * ------------------------------------------------------------------------- */

/**
 * The whole response, and why there is nothing else in it.
 *
 * Four fields. `path` so the caller knows which note the answer is about after a queue of probes;
 * `revision` as the precondition; `mtime` and `size` for display and coarse pre-filtering. No
 * properties, no headings, no tags, no content, no links — every one of those would mean parsing or
 * a graph walk, which is what this route exists to avoid.
 */
const revisionSchema = z
	.object({
		path: z.string().openapi({ description: 'The validated, normalised path that was read.' }),
		revision: z.string().openapi({
			description:
				'`sha256:` plus the hex digest of the note\u2019s UTF-8 bytes, computed from the read ' +
				'this request made. Pass it back as `expected_revision` on a write.',
		}),
		mtime: z.number().int().openapi({
			description: 'Epoch milliseconds, from stat. Reported for display; never a precondition.',
		}),
		size: z.number().int().nonnegative().openapi({ description: 'Bytes on disk, from stat.' }),
	})
	.openapi('Revision');

/**
 * The route.
 *
 * `request.query` is `VaultPathQuery`, declared once in `note-read.ts` and shared with the three
 * structure routes: the same parameter, validated identically, in one place — docs/internal/security.md's
 * "Paths are validated identically for the note-addressing query parameter and for any future
 * body-supplied path", turned into a single declaration rather than a promise.
 */
export const route = createRoute({
	method: 'get',
	path: '/v1/revision',
	operationId: 'read_revision',
	tags: ['notes'],
	summary: 'Report a note\u2019s content revision, for use as a write precondition.',
	description:
		'The cheapest precondition probe: reads the bytes, hashes them, and parses nothing. No ' +
		'structure, no content, no link graph. The revision is a hash of the content rather than a ' +
		'timestamp or a cache value, so it is a valid write precondition and read-your-writes holds.',
	...scopeExtension('vault:read'),
	request: { query: pathQuerySchema },
	responses: {
		200: {
			description: 'The revision, with the stat values beside it. Nothing here can be truncated.',
			...jsonBody(successEnvelope(revisionSchema, 'RevisionResponse')),
		},
		400: errorRefusal(400, ['INVALID_PATH', 'INVALID_ARGUMENT'], 'A path that failed the path policy, or a missing one.'),
		404: errorRefusal(404, ['NOTE_NOT_FOUND'], 'The vault holds no note at that path.'),
		429: errorRefusal(429, ['RATE_LIMITED'], 'The read budget or the in-flight cap refused on arrival.'),
		...SESSION_REFUSALS,
		503: errorRefusal(503, ['TRANSPORT_DISABLED'], 'The REST listener is switched off.'),
		500: errorRefusal(500, ['INTERNAL_ERROR'], 'A fault on this side.'),
	},
});

/* ------------------------------------------------------------------------- *
 * Mounting
 * ------------------------------------------------------------------------- */

/**
 * Register the route.
 *
 * Note read is core, so this is registered unconditionally and is never behind a toggle.
 */
export function registerRevision(mount: RouteMount, services: ResolvedAppServices): void {
	mount.app.openapi(
		{
			...route,
			middleware: guardFor(
				mount.chain,
				routeRequirement('vault:read'),
				mount.journal,
				mount.environment,
				'read_revision',
			),
		},
		async (c) => {
			const caller = c.get('caller');

			// Admission before any vault access, so a refused request costs one in-flight
			// slot rather than a link-graph copy. See `docs/internal/audit-hono-http.md` HTTP-002.
			const admission = await admitVaultRead(services, caller.identity.credentialId, caller.deadlineAtMs);
			try {
				const query = c.req.valid('query');
				const path = resolveNotePath(query.path, services.pathNormaliser, 'read_revision');

				// `revisionProbeOf`, not `snapshotOf`: one read and one hash, with no `parseNote`
				// behind it. That is the whole difference between this route and `/v1/note`, and it
				// is the reason both exist.
				const probe = await revisionProbeOf(requireVault(services), path);

				services.sessions?.recordRead(caller.identity.credentialId, path);
				return c.json(
					success(
						{
							path: probe.path,
							revision: probe.revision,
							mtime: probe.file.mtime,
							size: probe.file.size,
						},
						caller.envelope,
					),
					200,
				);
			} finally {
				admission.release();
			}
		},
	);
}