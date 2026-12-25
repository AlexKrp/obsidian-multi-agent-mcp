/** When something breaks, the user can see why, and the agent cannot. */

import { chmodSync, writeFileSync } from 'node:fs';

import type { App, MetadataCache, Vault } from 'obsidian';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createApp, type AppServices } from '../../src/adapters/http/app.js';
import { errorResponse } from '../../src/adapters/http/errors.js';
import { admitSearch } from '../../src/adapters/http/routes/search-runtime.js';
import { ChangeJournal } from '../../src/core/journal.js';
import type { ApiLog } from '../../src/core/log.js';
import { NO_DEPENDENCIES } from '../../src/core/dependencies.js';
import { revisionOf } from '../../src/core/vault/revision.js';
import { createApiLog } from '../../src/integrations/api-log.js';
import { createSmartConnectionsPort } from '../../src/integrations/obsidian-smart-connections.js';
import { createTemplaterPort } from '../../src/integrations/obsidian-templater.js';
import { createObsidianVaultPorts } from '../../src/integrations/obsidian-vault.js';
import { defaultSearchRuntime, mockVaultServices, readFailure, TRANSPORT_ON } from '../contract/fixtures.js';
import { createMockApp } from '../mocks/obsidian.js';
import { caller, openChanges } from '../support/changes-harness.js';
import { fakeSmartConnections, fakeTemplater, withPlugins } from '../support/plugins.js';

const MARKER = 'SECRET-FROM-A-NOTE';

function recordingLog() {
	return { request: vi.fn<ApiLog['request']>(), error: vi.fn<ApiLog['error']>(), debug: vi.fn<ApiLog['debug']>() };
}

/** The real vault adapter, over one note that cannot be read. */
function brokenVault(log: ApiLog) {
	const { vault, metadataCache } = createMockApp({ files: [{ path: 'Broken.md', readError: MARKER }] });
	return createObsidianVaultPorts(vault as unknown as Vault, metadataCache as unknown as MetadataCache, log);
}

function appWith(log: ApiLog, services: AppServices = {}) {
	return createApp({ ...mockVaultServices(), transport: TRANSPORT_ON, log, ...services });
}

const post = (body: object): RequestInit => ({
	method: 'POST',
	headers: { 'content-type': 'application/json' },
	body: JSON.stringify(body),
});

describe('the console', () => {
	const shown = { error: vi.spyOn(console, 'error'), warn: vi.spyOn(console, 'warn') };
	beforeEach(() => {
		shown.error.mockReset().mockImplementation(() => {});
		shown.warn.mockReset().mockImplementation(() => {});
	});
	afterEach(() => vi.clearAllMocks());

	it('always shows errors, and details only from the moment they are switched on', () => {
		let isOn = false;
		const log = createApiLog(() => isOn, () => {});
		const error = new Error('why');
		log.error('it broke', {}, error);
		log.debug('hidden');
		expect(shown.error).toHaveBeenCalledExactlyOnceWith('Agentic Obsidian:', 'it broke', {}, error);
		expect(shown.warn).not.toHaveBeenCalled();
		isOn = true;
		log.debug('visible', { ms: 3 });
		expect(shown.warn).toHaveBeenCalledExactlyOnceWith('Agentic Obsidian:', 'visible', { ms: 3 });
	});
});

describe('a request that fails', () => {
	it('on a fault, is one error with the id the client got and the original cause', async () => {
		const log = recordingLog();
		const response = await appWith(log, { vault: brokenVault(log) }).request('/v1/note?path=Broken.md');
		const text = await response.clone().text();
		const { meta } = await readFailure(response, 500, 'INTERNAL_ERROR');

		expect(text).not.toContain(MARKER);
		expect(log.error).toHaveBeenCalledOnce();
		const [, about, error] = log.error.mock.calls[0] ?? [];
		expect(about).toEqual({ request_id: meta.request_id, request: 'GET /v1/note' });
		expect(String((error as Error).cause)).toContain(MARKER);
	});

	it('on something nobody expected, is an error too', async () => {
		const log = recordingLog();
		const runtime = { vaultRevision: () => { throw new TypeError(MARKER); } } as unknown as NonNullable<AppServices['runtime']>;
		const journal = new ChangeJournal();
		const response = await appWith(log, { runtime, journal }).request('/v1/search/text', post({ query: 'x' }));

		expect(await response.clone().text()).not.toContain(MARKER);
		const { meta } = await readFailure(response, 500, 'INTERNAL_ERROR');
		// One id in all three places, although reading the body replaced the request.
		expect(log.error.mock.calls[0]?.[1]).toMatchObject({ request_id: meta.request_id });
		expect(journal.query({ limit: 1 }).entries[0]?.detail).toMatchObject({ request_id: meta.request_id });
		expect(log.error.mock.calls[0]?.[2]).toBeInstanceOf(TypeError);
	});

	it.each([
		['a missing note', '/v1/note?path=Nothing.md', 'NOTE_NOT_FOUND'],
		['wrong parameters', '/v1/note', 'INVALID_ARGUMENT'],
		['an unknown address', '/v1/nothing', 'OPERATION_NOT_FOUND'],
	])('on %s, is a detail and not an error', async (_what, path, code) => {
		const log = recordingLog();
		await appWith(log).request(path);
		expect(log.error).not.toHaveBeenCalled();
		expect(log.debug.mock.calls.map(([what]) => what)).toEqual([`refused with ${code}`]);
	});

	it('before it reaches a route, is a detail', async () => {
		const log = recordingLog();
		await appWith(log, { transport: { enabled: () => false } }).request('/v1/note?path=A.md');
		expect(log.debug.mock.calls.map(([what]) => what)).toEqual(['refused with TRANSPORT_DISABLED']);
	});
});

describe('a search', () => {
	it('is described by its counts, never by its words or filters', async () => {
		const log = recordingLog();
		await appWith(log).request('/v1/search/text', post({ query: MARKER, filters: { path_prefix: MARKER } }));
		expect(log.debug).toHaveBeenCalledWith('searched', expect.objectContaining({ result_cache: 'miss', files_read: 0 }));
		expect(JSON.stringify(log.debug.mock.calls)).not.toContain(MARKER);
	});

	it('that leaves out a note it cannot read says why', async () => {
		const log = recordingLog();
		const response = await appWith(log, { vault: brokenVault(log) }).request('/v1/search/text', post({ query: 'x' }));
		expect(response.status).toBe(200);
		expect(log.debug).toHaveBeenCalledWith('a note could not be read', { path: 'Broken.md' }, expect.any(Error));
	});
});

describe('the cause of an error', () => {
	const failing = () => Promise.reject(new Error(MARKER));
	const template = async (): Promise<unknown> => {
		const mock = createMockApp({ files: [{ path: 'Templates/T.md', content: `<% (() => { throw new Error('${MARKER}') })() %>` }] });
		withPlugins(mock, { 'templater-obsidian': fakeTemplater(mock, 'Templates').plugin });
		const { service } = await openChanges({ mock, templates: createTemplaterPort(mock as unknown as App) });
		const who = caller({ features: ['changes', 'templates'] });
		return service.plan(
			{ path: 'New.md', expectedRevision: null, operation: { type: 'create_from_template', template: 'Templates/T.md', answers: undefined } },
			{ ...who, gate: { ...who.gate, dependencies: { ...NO_DEPENDENCIES, templater: true } } },
		);
	};
	const save = async (): Promise<unknown> => {
		const { service } = await openChanges({
			files: [{ path: 'A.md', content: 'a' }],
			wrapWriter: (writer) => ({ ...writer, edit: failing }),
		});
		const plan = await service.plan({ path: 'A.md', expectedRevision: revisionOf('a'), operation: { type: 'replace_text', find: 'a', replace: 'b', expected_count: 1 } }, caller());
		return service.apply(plan.change, 'k', caller());
	};
	const embed = (): Promise<unknown> => {
		const smart = fakeSmartConnections([], {});
		smart.env.smart_sources.embed_model.embed = failing;
		const mock = withPlugins(createMockApp(), { 'smart-connections': smart });
		return createSmartConnectionsPort(mock as unknown as App).nearest(
			{ query: 'x' },
			{ prefix: '', limit: 1, yieldToEventLoop: () => Promise.resolve() },
		);
	};
	const admit = (): Promise<unknown> =>
		admitSearch(
			{ ...defaultSearchRuntime(), admit: failing },
			{ credentialId: 'c', expectedCost: 1, deadlineAtMs: null, now: () => 0, yieldToEventLoop: () => Promise.resolve() },
		);

	it.each([
		// The agent needs the script's reason to give a better answer.
		['a failed template', template, true],
		['a failed save', save, false],
		['a failed model', embed, false],
		['a failed admission', admit, false],
	])('is kept for %s, and is in the answer only for a template', async (_what, act, told) => {
		const error = await act().then(() => null, (thrown: unknown) => thrown as Error);
		expect(String(error?.cause)).toContain(MARKER);
		expect(await errorResponse(error, { requestId: 'req_1' }).text().then((text) => text.includes(MARKER))).toBe(told);
	});
});

describe('the change history', () => {
	it('says why a change could not be recorded', async () => {
		const log = recordingLog();
		const { root, service } = await openChanges({ files: [{ path: 'A.md', content: 'a' }], log });
		const plan = await service.plan({ path: 'A.md', expectedRevision: revisionOf('a'), operation: { type: 'replace_text', find: 'a', replace: 'b', expected_count: 1 } }, caller());
		chmodSync(`${root}/content`, 0o500);
		try {
			await expect(service.apply(plan.change, 'k', caller())).rejects.toMatchObject({ code: 'JOURNAL_UNAVAILABLE' });
		} finally {
			chmodSync(`${root}/content`, 0o700);
		}
		expect(log.error).toHaveBeenCalledExactlyOnceWith(expect.any(String), { request_id: 'req_1' }, expect.objectContaining({ code: 'EACCES' }));
	});

	it('says why it could not be opened', async () => {
		const { root } = await openChanges();
		writeFileSync(`${root}/vault.json`, 'damaged');
		const log = recordingLog();
		await openChanges({ root, log });
		expect(log.error).toHaveBeenCalledWith('the change history could not be opened', {}, expect.any(Error));
	});
});
