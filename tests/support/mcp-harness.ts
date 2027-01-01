/** The MCP endpoint through the official client, the real app, and the real credential store. No socket. */

import { Client, StreamableHTTPClientTransport, type Tool } from '@modelcontextprotocol/client';
import type { App } from 'obsidian';
import { expect, vi } from 'vitest';

import { createApp, type AppServices } from '../../src/adapters/http/app.js';
import { createMcpEndpoint } from '../../src/adapters/mcp/endpoint.js';
import { CredentialStore, type RoleCredential } from '../../src/core/auth/credentials.js';
import { createObsidianDependencyProbe } from '../../src/integrations/dependencies-obsidian.js';
import { createObsidianAppPort } from '../../src/integrations/obsidian-app.js';
import { createDataviewPort } from '../../src/integrations/obsidian-dataview.js';
import { createSmartConnectionsPort } from '../../src/integrations/obsidian-smart-connections.js';
import type { ApiLog } from '../../src/core/log.js';
import type { FeatureId } from '../../src/toggles.js';
import { mockVaultServices, portsOver } from '../contract/fixtures.js';
import type { MockFileFixture } from '../mocks/obsidian.js';
import { openChanges } from './changes-harness.js';

export const MCP_URL = 'http://127.0.0.1:27124/mcp';

export interface Envelope {
	readonly ok: boolean;
	readonly data: Record<string, unknown>;
	readonly error: { readonly code: string; readonly message: string; readonly recovery: { readonly action: string; readonly tool?: string; readonly parameters?: Record<string, unknown> } | null };
	readonly meta: Record<string, unknown>;
}

export const PLAN_A = '# Plan\n\nShip the release plan. [[Beta]]';

/** When a refusal names a tool, that tool takes its parameters as they are. With `send_again_with` they are only what changes. */
function expectCallable(recovery: Envelope['error']['recovery'], tools: readonly Tool[]): void {
	if (recovery?.tool === undefined) {
		return;
	}
	const schema = tools.find(({ name }) => name === recovery.tool)?.inputSchema;
	const sent = Object.keys(recovery.parameters ?? {});
	expect(Object.keys(schema?.properties ?? {}), `${recovery.action}: ${recovery.tool}`).toEqual(expect.arrayContaining(sent));
	if (recovery.action !== 'send_again_with') {
		expect(sent, `${recovery.action}: ${recovery.tool}`).toEqual(expect.arrayContaining([...(schema?.required ?? [])]));
	}
}

/** The endpoint, the REST app beside it, and a client for as many agents as a test needs. */
export async function setUp(
	on: { rest: boolean; mcp: boolean } = { rest: true, mcp: true },
	features: readonly FeatureId[] = ['context', 'changes', 'delete'],
	as: RoleCredential['role'] = 'writer',
	files: readonly MockFileFixture[] = [{ path: 'Plan A.md', content: PLAN_A }, { path: 'Beta.md', content: '# Beta' }],
	more: Partial<AppServices> = {},
) {
	let saved: readonly RoleCredential[] = [];
	const changes = await openChanges({ files });
	const { journal } = changes;
	const store = new CredentialStore(
		{
			read: () => saved,
			write: (next) => {
				saved = next;
				return Promise.resolve();
			},
		},
		() => Date.now(),
	);
	const log = { request: vi.fn<ApiLog['request']>(), error: vi.fn(), debug: vi.fn() };
	const services: AppServices = {
		...mockVaultServices(),
		log,
		vault: portsOver(changes.mock),
		semantic: createSmartConnectionsPort(changes.mock as unknown as App),
		dataview: createDataviewPort(changes.mock as unknown as App),
		obsidian: createObsidianAppPort(changes.mock as unknown as App, () => null),
		changes: changes.service,
		journal,
		transport: { enabled: (id) => on[id] },
		auth: store,
		sessions: store,
		features: { enabled: () => features, dependencies: () => createObsidianDependencyProbe(changes.mock as unknown as App).status() },
		...more,
	};
	const mcp = createMcpEndpoint(services, store);
	const rest = createApp(services);
	const role = await store.createRole({ label: 'team', role: as, neverExpires: false });

	const connect = async (mode: 'legacy' | 'auto' = 'auto', token = role.token) => {
		const client = new Client({ name: 'test', version: '1' }, { versionNegotiation: { mode } });
		await client.connect(
			new StreamableHTTPClientTransport(new URL(MCP_URL), {
				fetch: (input, init) => mcp.fetch(new Request(input, init)),
				// `host` because there is no socket to add it.
				requestInit: { headers: { host: '127.0.0.1:27124', authorization: `Bearer ${token}` } },
			}),
		);
		// Listed first, because the client then checks every success against its output schema.
		const { tools } = await client.listTools();
		const call = async (name: string, args: Record<string, unknown> = {}) => {
			const result = await client.callTool({ name, arguments: args });
			const envelope = result.structuredContent as Envelope;
			expect(result.content).toEqual([{ type: 'text', text: JSON.stringify(envelope) }]);
			expect(result.isError === true).toBe(!envelope.ok);
			if (!envelope.ok) {
				expectCallable(envelope.error.recovery, tools);
			}
			return envelope;
		};
		const open = async (name?: string) =>
			String((await call('open_session', name === undefined ? {} : { name })).data['credential_id']);
		return { client, tools, call, open };
	};
	const post = (headers: Record<string, string> = {}, body: string = '{}') =>
		mcp.fetch(
			new Request(MCP_URL, {
				method: 'POST',
				headers: { host: '127.0.0.1:27124', authorization: `Bearer ${role.token}`, 'content-type': 'application/json', ...headers },
				body,
			}),
		);
	return { store, journal, log, changes, mcp, rest, role, connect, post };
}
