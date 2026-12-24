import { describe, expect, it } from 'vitest';

import { servedTransports } from '../../src/adapters/http/app.js';

/**
 * Which transports this build claims to serve, as `GET /v1/capabilities` and `GET /v1/health`
 * publish it. A transport reported on and then refusing every request is the worst pair of answers.
 */
describe('served transports', () => {
	it.each([
		[false, false],
		[true, false],
		[false, true],
		[true, true],
	])('answers each switch on its own: rest %s, mcp %s', (rest, mcp) => {
		const state = servedTransports(
			() => rest,
			() => mcp,
		);
		expect(state.enabled('rest')).toBe(rest);
		expect(state.enabled('mcp')).toBe(mcp);
	});

	it('reads the settings per call, so a change hot-applies', () => {
		let on = false;
		const state = servedTransports(
			() => on,
			() => on,
		);
		expect([state.enabled('rest'), state.enabled('mcp')]).toEqual([false, false]);
		on = true;
		expect([state.enabled('rest'), state.enabled('mcp')]).toEqual([true, true]);
	});
});
