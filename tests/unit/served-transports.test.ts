import { describe, expect, it } from 'vitest';

import { servedTransports } from '../../src/adapters/http/app.js';
import { NO_TRANSPORTS } from '../../src/adapters/http/middleware.js';

/**
 * Which transports this build claims to serve.
 *
 * A small module with a disproportionate amount of risk in it, because the answer is published
 * in `GET /v1/capabilities` and `GET /v1/health` — the two documents an agent reads to decide
 * what it can call. A transport reported enabled and then answering `OPERATION_NOT_FOUND` for
 * every path is the worst pair of answers available, and it is exactly what happened when this
 * rule lived as `enabled: () => restEnabled` in `src/main.ts`: MCP came back enabled on a build
 * with no MCP adapter, which is Phase 5.
 *
 * It survived every unit test because the composition root has no unit coverage by design — it
 * needs a running Obsidian. It was found by running the API. These tests are the reason it
 * cannot come back.
 */

describe('served transports', () => {
	it('reports REST enabled when the setting is on', () => {
		expect(servedTransports(() => true).enabled('rest')).toBe(true);
	});

	it('reports REST disabled when the setting is off', () => {
		expect(servedTransports(() => false).enabled('rest')).toBe(false);
	});

	it('never reports MCP enabled, because this build does not serve it', () => {
		// The assertion that matters. MCP is Phase 5; no MCP route is registered, so a true here
		// would advertise a surface that answers OPERATION_NOT_FOUND for every path.
		expect(servedTransports(() => true).enabled('mcp')).toBe(false);
		expect(servedTransports(() => false).enabled('mcp')).toBe(false);
	});

	it('agrees with NO_TRANSPORTS when the setting is off', () => {
		const state = servedTransports(() => false);

		expect(state.enabled('rest')).toBe(NO_TRANSPORTS.enabled('rest'));
		expect(state.enabled('mcp')).toBe(NO_TRANSPORTS.enabled('mcp'));
	});

	it('reads the setting per call, so a change hot-applies', () => {
		// A captured boolean would be a snapshot from composition time, and docs/transport.md's
		// rule is that a transport change takes effect immediately.
		let enabled = false;
		const state = servedTransports(() => enabled);

		expect(state.enabled('rest')).toBe(false);
		enabled = true;
		expect(state.enabled('rest')).toBe(true);
		enabled = false;
		expect(state.enabled('rest')).toBe(false);
	});

	it('does not read the setting at all when asked about MCP', () => {
		// MCP's answer must not depend on the REST switch in either direction, so the predicate
		// is order-independent rather than "rest first, then check the flag".
		let read = false;
		const state = servedTransports(() => {
			read = true;
			return true;
		});

		expect(state.enabled('mcp')).toBe(false);
		expect(read).toBe(false);
	});
});