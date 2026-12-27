import { describe, expect, it } from 'vitest';

import { budgetReport, createBudget, omitted, spend } from '../../src/core/budget.js';
import { buildContentMeta, buildMeta, failure, success, successContent } from '../../src/core/envelope.js';
import { byteCostOf } from '../../src/core/search/scan.js';
import type { ContentEnvelope, ContentMeta, Envelope, ResponseMeta } from '../../src/types.js';
import { ApiError } from '../../src/types.js';

/**
 * The envelope, and the guarantee that a content-bearing response cannot exist
 * without saying whether it was truncated.
 *
 * The behavioural tests below are ordinary; the type-level tests at the bottom are
 * the point of the file. `@ts-expect-error` is checked by `tsc --noEmit`, so a
 * guarantee that decays turns `task typecheck` red instead of quietly allowing an
 * envelope that never declares truncation — which an agent would read as a complete
 * answer. See docs/internal/testing.md, "Contract tests", and AGENTS.md, "Definition of
 * done".
 */

interface NoteData {
	readonly path: string;
}

const CONTEXT = { requestId: 'req_1' };

/** A budget with something spent, so "what was spent" is distinguishable from zero. */
const REPORT = budgetReport(spend(spend(createBudget(50_000, 20), 18_340, 3), 0, 0));

const CORE_META: ResponseMeta = { request_id: 'req_1', api_version: 'v1', warnings: [] };

describe('buildMeta', () => {
	it('carries correlation, version, and warnings', () => {
		expect(buildMeta(CONTEXT)).toEqual({
			request_id: 'req_1',
			api_version: 'v1',
			warnings: [],
		});
	});

	it('defaults warnings to an empty list rather than leaving the key out', () => {
		expect(Object.keys(buildMeta(CONTEXT))).toEqual(['request_id', 'api_version', 'warnings']);
	});

	it('passes warnings through', () => {
		expect(buildMeta({ requestId: 'req_2', warnings: ['index stale'] }).warnings).toEqual([
			'index stale',
		]);
	});
});

describe('success', () => {
	it('is unchanged for a caller that knows nothing about budgets', () => {
		const envelope = success({ path: 'Projects/Roadmap.md' }, CONTEXT);
		expect(envelope).toEqual({
			ok: true,
			data: { path: 'Projects/Roadmap.md' },
			meta: CORE_META,
		});
	});

	it('puts no truncation field on a core-only response', () => {
		// The point of extending ResponseMeta instead of widening it: a field that can
		// never vary teaches an agent to read `truncated` without checking for it.
		const keys = Object.keys(success({ path: 'n.md' }, CONTEXT).meta);
		expect(keys).not.toContain('truncated');
		expect(keys).not.toContain('omitted');
		expect(keys).not.toContain('returned_bytes');
		expect(keys).not.toContain('budget');
	});
});

describe('failure', () => {
	it('serialises only the code, message, retryability, and recovery', () => {
		const error = new ApiError('REVISION_CONFLICT', 'The note changed after it was read.', {
			recovery: { action: 'read_latest', tool: 'read_note', parameters: { path: 'a.md' } },
		});
		expect(failure(error, CONTEXT)).toEqual({
			ok: false,
			error: {
				code: 'REVISION_CONFLICT',
				message: 'The note changed after it was read.',
				retryable: false,
				recovery: {
					action: 'read_latest',
					tool: 'read_note',
					parameters: { path: 'a.md' },
				},
			},
			meta: CORE_META,
		});
	});

	it('declares no truncation metadata, because a failure has no content to truncate', () => {
		const meta = failure(new ApiError('INTERNAL_ERROR', 'm'), CONTEXT).meta;
		expect(Object.keys(meta)).toEqual(['request_id', 'api_version', 'warnings']);
	});
});

describe('buildContentMeta', () => {
	it('reports what was spent, in both units and in bytes', () => {
		const meta = buildContentMeta(CONTEXT, { report: REPORT });
		expect(meta.returned_bytes).toBe(18_340);
		expect(meta.budget).toEqual({
			requested_bytes: 50_000,
			returned_bytes: 18_340,
			requested_items: 20,
			returned_items: 3,
		});
	});

	it('cannot report a returned figure the budget report disagrees with', () => {
		// `returned_bytes` is read from the report rather than passed separately, so
		// the flat field and the nested one are one number, not two claims.
		expect(buildContentMeta(CONTEXT, { report: REPORT }).returned_bytes).toBe(
			buildContentMeta(CONTEXT, { report: REPORT }).budget.returned_bytes,
		);
	});

	it('reports nothing spent for an untouched budget', () => {
		const meta = buildContentMeta(CONTEXT, { report: budgetReport(createBudget(500, 5)) });
		expect(meta.returned_bytes).toBe(0);
		expect(meta.truncated).toBe(false);
		expect(meta.omitted).toEqual([]);
	});

	it('always carries an omitted list, empty rather than absent', () => {
		// "I dropped nothing" and "this response never said" are different answers,
		// and only the first one is honest.
		expect(Object.keys(buildContentMeta(CONTEXT, { report: REPORT }))).toContain('omitted');
	});

	it('passes omitted items through with their reasons and relations', () => {
		const list = [
			omitted('Projects/Old-Plan.md', 'max_items', 'inbound'),
			omitted('Projects/Archive.md', 'max_bytes'),
			omitted('Projects/Deep.md', 'depth_limit', 'outbound'),
		];
		const meta = buildContentMeta(CONTEXT, { report: REPORT, omitted: list });
		expect(meta.omitted).toEqual(list);
		expect(meta.omitted[1]?.relation).toBeUndefined();
		expect(Object.keys(meta.omitted[1] ?? {})).toEqual(['path', 'reason']);
	});

	it('preserves omission order, so the caller can match names to positions', () => {
		const meta = buildContentMeta(CONTEXT, {
			report: REPORT,
			omitted: [omitted('b.md', 'max_items'), omitted('a.md', 'max_bytes')],
		});
		expect(meta.omitted.map((item) => item.path)).toEqual(['b.md', 'a.md']);
	});
});

describe('truncated is derived from evidence, never asserted', () => {
	it('is true when items were named as dropped', () => {
		const meta = buildContentMeta(CONTEXT, {
			report: REPORT,
			omitted: [omitted('Projects/Old-Plan.md', 'max_items')],
		});
		expect(meta.truncated).toBe(true);
	});

	it('is true when a cursor says more remains', () => {
		expect(buildContentMeta(CONTEXT, { report: REPORT, next_cursor: 'cursor_123' }).truncated).toBe(
			true,
		);
	});

	it('is false when nothing was dropped and there is no next page', () => {
		expect(buildContentMeta(CONTEXT, { report: REPORT }).truncated).toBe(false);
	});

	it('cannot be built as truncated with nothing named', () => {
		// The bug this prevents: `truncated: true, omitted: []`, which tells an agent
		// to distrust a result without telling it what it is missing. There is no
		// parameter through which to say it.
		const meta = buildContentMeta(CONTEXT, { report: REPORT, omitted: [] });
		expect(meta.truncated).toBe(false);
		expect(meta.omitted).toHaveLength(0);
	});

	it('names the reason a scan stopped, so a partial answer is attributable', () => {
		const meta = buildContentMeta(CONTEXT, {
			report: REPORT,
			omitted: [omitted('Projects/Scan-Rest.md', 'rate_limit')],
		});
		expect(meta.truncated).toBe(true);
		expect(meta.omitted[0]?.reason).toBe('rate_limit');
	});
});

describe('next_cursor', () => {
	it('is absent rather than null when there is no next page', () => {
		// Token safety: `"next_cursor": null` spends about twenty bytes on every
		// content response to say nothing, on a byte-budgeted endpoint.
		const meta = buildContentMeta(CONTEXT, { report: REPORT });
		expect(Object.keys(meta)).not.toContain('next_cursor');
		expect(meta.next_cursor).toBeUndefined();
	});

	it('never serialises an undefined value for the key', () => {
		// `exactOptionalPropertyTypes` is why the builder branches instead of writing
		// `next_cursor: undefined`: a consumer distinguishes the two.
		expect(JSON.parse(JSON.stringify(buildContentMeta(CONTEXT, { report: REPORT })))).not.toHaveProperty(
			'next_cursor',
		);
	});

	it('is present and opaque when there is a next page', () => {
		expect(buildContentMeta(CONTEXT, { report: REPORT, next_cursor: 'cursor_123' }).next_cursor).toBe(
			'cursor_123',
		);
	});

	it('rejects a blank cursor rather than publishing an unusable one', () => {
		// `decodeCursor('')` rejects a blank cursor, so emitting one hands every
		// client a token guaranteed to fail. It can only come from a caller that meant
		// "no cursor", which is an internal invariant, not a bad request.
		try {
			buildContentMeta(CONTEXT, { report: REPORT, next_cursor: '' });
			expect.unreachable('expected a blank cursor to be rejected');
		} catch (error) {
			expect(error).toBeInstanceOf(ApiError);
			const api = error as ApiError;
			expect(api.code).toBe('INTERNAL_ERROR');
			expect(api.retryable).toBe(false);
		}
	});
});

describe('successContent', () => {
	it('returns one uniform envelope shape, differing from core only in meta', () => {
		const envelope = successContent({ path: 'Projects/Roadmap.md' }, CONTEXT, { report: REPORT });
		expect(envelope.ok).toBe(true);
		expect(envelope.data).toEqual({ path: 'Projects/Roadmap.md' });
		expect(envelope.meta.request_id).toBe('req_1');
		expect(envelope.meta.api_version).toBe('v1');
		expect(envelope.meta.truncated).toBe(false);
		// Not the 18,340 it was handed: the size of the envelope that actually came back.
		// `docs/internal/audit-repository.md` R-006 — the fitters charge one value in isolation, so the
		// key names, the braces and the whole of `meta` used to be free, and this number
		// under-reported on 100% of responses by 10-15% with nothing saying so.
		expect(envelope.meta.returned_bytes).toBe(byteCostOf(envelope));
		expect(envelope.meta.budget.returned_bytes).toBe(envelope.meta.returned_bytes);
		expect(envelope.meta.omitted).toEqual([]);
	});

	it('counts the omission list, which is the part that grows with the request', () => {
		// `max_results` has no published ceiling, so the omission list is the one member of a
		// response whose length a caller controls without bound. Charged in isolation it was
		// free, which meant a caller could ask for a budget of 100 bytes and receive megabytes
		// of `omitted`.
		const few = successContent(
			{ path: 'n.md' },
			CONTEXT,
			{ report: REPORT, omitted: [omitted('a.md', 'max_items')] },
		);
		const many = successContent(
			{ path: 'n.md' },
			CONTEXT,
			{
				report: REPORT,
				omitted: Array.from({ length: 50 }, (_, index) => omitted(`note-${String(index)}.md`, 'max_bytes')),
			},
		);

		expect(many.meta.returned_bytes).toBeGreaterThan(few.meta.returned_bytes + 1_000);
		expect(many.meta.returned_bytes).toBe(byteCostOf(many));
	});

	it('keeps the caller-supplied warnings beside the structured declarations', () => {
		const envelope = successContent(
			{ path: 'n.md' },
			{ requestId: 'req_9', warnings: ['1 neighbour omitted by max_results'] },
			{ report: REPORT, omitted: [omitted('Projects/Old-Plan.md', 'max_items')] },
		);
		expect(envelope.meta.warnings).toEqual(['1 neighbour omitted by max_results']);
		expect(envelope.meta.truncated).toBe(true);
		expect(envelope.meta.omitted).toHaveLength(1);
	});

	it('names every omission from a budget-bound context bundle', () => {
		// docs/internal/context-retrieval.md: "I found 6, here are 3, and here are the 3 I
		// left out" — the property that makes a partial answer usable.
		const envelope = successContent(
			{ path: 'Projects/Roadmap.md' },
			{ requestId: 'req_8', warnings: ['1 neighbour omitted by max_results'] },
			{
				report: REPORT,
				omitted: [
					omitted('Projects/Old-Plan.md', 'max_items', 'inbound'),
					omitted('Projects/Archive.md', 'max_bytes', 'inbound'),
				],
			},
		);
		expect(envelope.meta.truncated).toBe(true);
		expect(envelope.meta.omitted.map((item) => item.reason)).toEqual(['max_items', 'max_bytes']);
	});
});

describe('type-level guarantee', () => {
	const data: NoteData = { path: 'Projects/Roadmap.md' };

	it('rejects a content envelope built from core meta alone', () => {
		// @ts-expect-error — a content-bearing envelope must declare truncation.
		const incomplete: ContentEnvelope<NoteData> = { ok: true, data, meta: CORE_META };
		// The declaration is the assertion. Touching the value keeps it used; if the
		// type ever stops rejecting this line, the directive becomes unused and
		// `task typecheck` fails.
		expect(incomplete.meta.request_id).toBe('req_1');
	});

	it('rejects a content envelope that omits only the omission list', () => {
		// @ts-expect-error — `truncated` without `omitted` names no dropped item.
		const meta: ContentMeta = { ...CORE_META, truncated: true, returned_bytes: 10, budget: REPORT };
		const unnamed: ContentEnvelope<NoteData> = { ok: true, data, meta };
		expect(unnamed.meta.truncated).toBe(true);
	});

	it('rejects a content envelope that declares truncation but no spend', () => {
		// @ts-expect-error — a response that cannot say what it cost is not bounded.
		const meta: ContentMeta = { ...CORE_META, truncated: true, omitted: [] };
		const unpriced: ContentEnvelope<NoteData> = { ok: true, data, meta };
		expect(unpriced.meta.omitted).toEqual([]);
	});

	it('rejects a content envelope whose spend is reported but unbounded', () => {
		// @ts-expect-error — `returned_bytes` alone is not the budget; it cannot say
		// what was asked for, so a caller cannot tell whether it got everything.
		const meta: ContentMeta = { ...CORE_META, truncated: false, omitted: [], returned_bytes: 10 };
		const unpriced: ContentEnvelope<NoteData> = { ok: true, data, meta };
		expect(unpriced.meta.returned_bytes).toBe(10);
	});

	it('rejects core success output where a content envelope is required', () => {
		// @ts-expect-error — the general envelope is not a content envelope.
		const mislabelled: ContentEnvelope<NoteData> = success(data, CONTEXT);
		expect(mislabelled.ok).toBe(true);
	});

	it('accepts a content envelope built by the sanctioned builder', () => {
		const built: ContentEnvelope<NoteData> = successContent(data, CONTEXT, { report: REPORT });
		expect(built.meta.truncated).toBe(false);
	});

	it('keeps both success arms available on the one uniform envelope type', () => {
		const core: Envelope<NoteData> = success(data, CONTEXT);
		const content: Envelope<NoteData> = successContent(data, CONTEXT, { report: REPORT });
		expect(core.meta.request_id).toBe(content.meta.request_id);

		if ('truncated' in core.meta) {
			// Unreachable, and deliberately so: reading `truncated` on a response that
			// never promised it is the mistake the type now prevents.
			expect.unreachable('a core-only meta must not carry truncation metadata');
		}
		if ('truncated' in content.meta) {
			expect(content.meta.truncated).toBe(false);
		} else {
			expect.unreachable('a content envelope must carry truncation metadata');
		}
	});

	it('rejects reading truncation metadata without narrowing to the content arm', () => {
		const envelope: Envelope<NoteData> = success(data, CONTEXT);
		// `unknown` rather than `boolean`: the rejected access is an error-typed value,
		// and naming it precisely would only move the complaint to the assignment.
		// @ts-expect-error — `truncated` is not on `ResponseMeta`; narrow first.
		const flag: unknown = envelope.meta.truncated;
		expect(flag).toBeUndefined();
	});
});