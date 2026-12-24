/**
 * `GET /v1/search/status` — whether this vault can be searched, and by what.
 *
 * ## Why this is core
 *
 * Because it is the answer to "can I search this vault at all?", and a caller must be able to ask
 * that *before* trying. It is deliberately **not** behind the `search` feature toggle: that toggle
 * exists for a later phase, and gating this behind the thing it would report would make it answer
 * `FEATURE_DISABLED` when switched off — true, and useless, because the toggle is the one thing a
 * caller cannot see from outside.
 *
 * ## What it does not report, and why that is the interesting part
 *
 * There is no `semantic_index` block, no provider list beyond the one that exists, and no
 * `unavailable_reason`. An earlier draft reported `smart-connections` as unavailable and the index
 * as `unavailable`, which was technically honest and practically useless: it described a feature
 * this build does not have, in a vocabulary that implies it might be switched on.
 *
 * A status document is read to decide what to call. Listing a capability that cannot be enabled in
 * this version invites a caller to plan around it, and `OPERATION_NOT_FOUND` at call time is a worse
 * experience than a status document that simply does not mention it. **What a build does not have is
 * not a status; it is an absence.** The `search` feature still appears in
 * `GET /v1/capabilities`, where feature availability belongs, with the reason it is unavailable.
 *
 * ## It reports availability, not results
 *
 * Every field is a fact about this installation rather than the vault's content, which is why this
 * route needs `metadata:read` and not `vault:read` — the same reasoning `GET /v1/health` records.
 *
 * ## No `obsidian` import
 *
 * Nothing here names an Obsidian type.
 */

import { createRoute, z } from '@hono/zod-openapi';

import { scopeExtension } from '../../../core/auth/scopes.js';
import { success } from '../../../core/envelope.js';
import { successEnvelope, errorRefusal, jsonBody, readonlyArray, SESSION_REFUSALS } from '../schema.js';
import { guardFor, routeRequirement, type RouteMount } from './mount.js';
import { SEARCH_PROVIDERS } from '../search-schema.js';
import type { ResolvedAppServices } from '../app.js';

const searchStatusSchema = z
	.object({
		/**
		 * The served paths, published rather than left for a client to hardcode.
		 *
		 * Literals so the document states the paths and a client can read them from discovery
		 * instead of embedding a string that can drift.
		 */
		routes: z
			.object({
				text: z.literal('/v1/search/text'),
				metadata: z.literal('/v1/search/metadata'),
			})
			.openapi({ description: 'Every search path this build serves.' }),
		/**
		 * What answers a search. `obsidian-core` means Obsidian itself: no index, no plugin, and
		 * nothing to install.
		 */
		providers: readonlyArray(z.enum(SEARCH_PROVIDERS)).openapi({
			description: 'The providers that can answer a search in this build.',
		}),
		/**
		 * Whether the REST transport is currently accepting requests.
		 *
		 * Repeated here rather than left to `GET /v1/health` so a caller that reached this endpoint
		 * has the whole picture in one place. It reads the same `TransportState` seam the check chain
		 * reads, so the two can never disagree.
		 */
		rest_enabled: z.boolean().openapi({ description: 'Whether the REST listener is accepting requests.' }),
	})
	.openapi('SearchStatus');

const route = createRoute({
	method: 'get',
	path: '/v1/search/status',
	operationId: 'read_search_status',
	tags: ['search'],
	summary: 'Report that this vault can be searched, and by which provider.',
	description:
		'Whether search is possible in this vault right now. Core, and deliberately not behind the ' +
		'`search` feature toggle: a caller must be able to ask whether search is possible before ' +
		'trying, and gating this behind the thing it would report would make it answer ' +
		'FEATURE_DISABLED when switched off — true, and useless, because the toggle is the one thing ' +
		'a caller cannot see from outside. Reports availability rather than results, which is why it ' +
		'needs `metadata:read` and not `vault:read`. This build has no semantic provider, so there is ' +
		'no semantic entry here at all: a status document listing a capability that cannot be enabled ' +
		'in this version invites a caller to plan around it, and what a build does not have is an ' +
		'absence rather than a status. The `search` feature still appears in GET /v1/capabilities with ' +
		'the reason it is unavailable.',
	...scopeExtension('metadata:read'),
	responses: {
		200: {
			description: 'Search availability. Nothing here is content, so nothing here can be truncated.',
			...jsonBody(successEnvelope(searchStatusSchema, 'SearchStatusResponse')),
		},
		...SESSION_REFUSALS,
		503: errorRefusal(503, ['TRANSPORT_DISABLED'], 'The REST listener is switched off.'),
		500: errorRefusal(500, ['INTERNAL_ERROR'], 'A fault on this side.'),
	},
});

/**
 * Register the route.
 *
 * Core, so registered unconditionally: a capability that vanished when something was off could not
 * tell an agent it was off.
 */
export function registerSearchStatus(mount: RouteMount, services: ResolvedAppServices): void {
	mount.app.openapi(
		{
			...route,
			middleware: guardFor(mount.chain, routeRequirement('metadata:read'), mount.journal, mount.environment, 'read_search_status'),
		},
		(c) => {
			const caller = c.get('caller');

			return c.json(
				success(
					{
						// `as const` because the schema declares literals. Without it these widen to
						// `string` and the failure appears as an opaque "handler is not assignable to
						// Handler" on registration rather than as the type mismatch it is.
						routes: {
							text: '/v1/search/text',
							metadata: '/v1/search/metadata',
						} as const,
						// Both routes answered this request through Obsidian itself, so the provider is a
						// fact rather than a hope. Stated explicitly because a client deciding between a
						// lexical and a metadata search needs to know neither needs a plugin.
						//
						// Annotated rather than written inline: in a mutable array literal `'obsidian-core'`
						// widens to `string`, and the failure surfaces as an opaque "handler is not
						// assignable to Handler" rather than as the literal-vs-string mismatch it is.
						providers: SEARCH_PROVIDERS satisfies z.infer<typeof searchStatusSchema>['providers'],
						rest_enabled: services.transport.enabled('rest'),
					},
					{ requestId: caller.requestId },
				),
				200,
			);
		},
	);
}