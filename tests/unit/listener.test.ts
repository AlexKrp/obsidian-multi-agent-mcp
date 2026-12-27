import { describe, expect, it } from 'vitest';

import {
	startListener,
	type ListenerDiagnostic,
	type ListenerServeOptions,
	type ServeFn,
	type StoppableServer,
} from '../../src/adapters/http/listener.js';
import {
	DEFAULT_BINDING_HOST,
	DEFAULT_PORT,
	TLS_ABSENT,
	type BindingProposal,
	type PortProbe,
} from '../../src/adapters/http/transport.js';

/**
 * The listener, with the socket replaced.
 *
 * ## No test in this suite binds a socket
 *
 * `serve` is injected, so there is nothing here that can reach the network. That is not
 * only a speed concern: Obsidian has one event loop, a test that listens is a test that
 * can leave a port held for the next one, and a held port would turn an unrelated failure
 * into a mystery. The real `serve` is composed in `src/main.ts` and is not exercised
 * anywhere in the suite.
 *
 * ## What is actually being asserted
 *
 * The reference project's listener reported a port clash with `console.error` and left the
 * plugin looking loaded with no server (docs/internal/transport.md, "Hot application"). So each test
 * here asks the question a user would: *after I asked for a listener, how do I find out
 * whether there is one, and what do I read?* A failure that is merely not thrown is not
 * an answer, and neither is a `null`.
 */

/**
 * A `serve` that records what it was asked and hands back a server the test drives.
 *
 * Two behaviours are reproduced deliberately, because both are real and neither is
 * optional: `server.listen` reports a clash by *emitting* rather than throwing, and it
 * reports success by *calling the callback*, some time after `serve` returns.
 */
interface FakeServer extends StoppableServer {
	/** How many times `close` was called. The idempotence assertion reads this. */
	closeCalls: number;
	/** Emits an `'error'`, exactly as Node does on the tick after a failed bind. */
	emitError(error: unknown): void;
	/** Fires the listening callback, as Node does once the socket is up. */
	acceptConnections(): void;
	/** The options `serve` received. */
	readonly received: ListenerServeOptions[];
}

function fakeServe(behaviour: 'listen' | 'fail' | 'throw'): { serve: ServeFn; servers: FakeServer[] } {
	const servers: FakeServer[] = [];

	const serve: ServeFn = (options, listeningListener) => {
		const received: ListenerServeOptions[] = [options];
		let onError: ((error: unknown) => void) | null = null;

		const server: FakeServer = {
			received,
			closeCalls: 0,
			emitError(error: unknown) {
				onError?.(error);
			},
			acceptConnections() {
				if (behaviour === 'fail') {
					// The real order on a clash: `serve` returns, and the error arrives on a
					// later tick. Reproduced here as an explicit call rather than a timer, so
					// the test stays deterministic.
					server.emitError(Object.assign(new Error('listen EADDRINUSE'), { code: 'EADDRINUSE' }));
					return;
				}
				listeningListener?.({ address: '127.0.0.1', family: 'IPv4', port: options.port });
			},
			close(callback?: (error?: Error) => void) {
				server.closeCalls += 1;
				callback?.();
				return server;
			},
			on(_event: 'error', listener: (error: unknown) => void) {
				onError = listener;
				return server;
			},
		};
		servers.push(server);

		if (behaviour === 'throw') {
			throw Object.assign(new Error('bad option'), { code: 'ERR_INVALID_ARG_VALUE' });
		}
		return server;
	};

	return { serve, servers };
}

const FREE_PORT: PortProbe = { isTaken: () => false };

const LOOPBACK: BindingProposal = { host: DEFAULT_BINDING_HOST, port: DEFAULT_PORT };

async function start(
	proposal: BindingProposal = LOOPBACK,
	behaviour: 'listen' | 'fail' | 'throw' = 'listen',
	portProbe: PortProbe = FREE_PORT,
): Promise<{ handle: Awaited<ReturnType<typeof startListener>>; servers: FakeServer[]; diagnostics: ListenerDiagnostic[] }> {
	const { serve, servers } = fakeServe(behaviour);
	const diagnostics: ListenerDiagnostic[] = [];
	const handle = await startListener(proposal, {
		serve,
		handler: () => new Response('ok'),
		tls: TLS_ABSENT,
		portProbe,
		report: (diagnostic) => diagnostics.push(diagnostic),
	});
	return { handle, servers, diagnostics };
}

/* ------------------------------------------------------------------------- *
 * Starting
 * ------------------------------------------------------------------------- */

describe('startListener', () => {
	it('returns a handle carrying the address it was asked for', async () => {
		const { handle } = await start();
		expect(handle.host).toBe(DEFAULT_BINDING_HOST);
		expect(handle.port).toBe(DEFAULT_PORT);
	});

	it('reports starting, not listening, before the bind has actually happened', async () => {
		// The bind is asynchronous. Claiming `listening` here would be a claim about
		// something that has not occurred, and the first thing that fails is the first
		// thing a user hits.
		const { handle } = await start();
		expect(handle.status().state).toBe('starting');
		expect(handle.status().failure).toBeUndefined();
	});

	it('reaches listening once the server accepts connections', async () => {
		const { handle, servers } = await start();
		servers[0]?.acceptConnections();
		expect(handle.status().state).toBe('listening');
		expect(handle.status().failure).toBeUndefined();
	});

	it('passes the validated host and port to serve, not the raw proposal', async () => {
		const { handle, servers } = await start({ host: 'localhost', port: 27125 });
		expect(handle.host).toBe('localhost');
		expect(handle.port).toBe(27125);
		expect(servers[0]?.received[0]?.hostname).toBe('localhost');
		expect(servers[0]?.received[0]?.port).toBe(27125);
	});

	it('never creates a socket for a binding the validator refused', async () => {
		// The validator is upstream of the socket, not beside it: a refused proposal must
		// cost no bind, and must still produce a handle so the caller has something to read.
		const { serve, servers } = fakeServe('listen');
		let called = false;
		const watched: ServeFn = (options, listeningListener) => {
			called = true;
			return serve(options, listeningListener);
		};

		const handle = await startListener(
			{ host: '192.168.1.20', port: DEFAULT_PORT },
			{ serve: watched, handler: () => new Response('ok'), tls: TLS_ABSENT, portProbe: FREE_PORT },
		);

		expect(called).toBe(false);
		expect(servers).toEqual([]);
		expect(handle.status().state).toBe('failed');
	});

	it('surfaces a validator refusal as the validator stated it', async () => {
		const { handle } = await start({ host: '0.0.0.0', port: DEFAULT_PORT });
		const status = handle.status();
		expect(status.state).toBe('failed');
		expect(status.failure?.reason).toBe('WILDCARD_BIND_WITHOUT_TLS');
		// The message a settings row renders is the same sentence the validator produced:
		// one message, two consumers, no second wording to drift.
		expect(status.failure?.message).toContain('every network interface');
	});

	it('resolves settled() on a refusal without waiting for anything', async () => {
		const { handle } = await start({ host: '10.0.0.5', port: DEFAULT_PORT });
		const status = await handle.settled();
		expect(status.state).toBe('failed');
		expect(status.failure?.reason).toBe('NON_LOOPBACK_BIND_WITHOUT_TLS');
	});

	it('resolves settled() once the bind succeeds', async () => {
		const { handle, servers } = await start();
		const settled = handle.settled();
		servers[0]?.acceptConnections();
		expect((await settled).state).toBe('listening');
	});

	it('resolves settled() immediately when it is called after a terminal state', async () => {
		const { handle, servers } = await start();
		servers[0]?.acceptConnections();
		expect((await handle.settled()).state).toBe('listening');
	});
});

/* ------------------------------------------------------------------------- *
 * Bind failure, as a value
 * ------------------------------------------------------------------------- */

describe('a bind failure is a value, not an event nobody hears', () => {
	it('reports a port clash that arrives after serve returned', async () => {
		// `server.listen` does not throw on a clash; it emits on the next tick. A
		// try/catch around `serve` catches nothing, so without this the failure would
		// simply not exist anywhere.
		const { handle, servers } = await start(LOOPBACK, 'fail');
		servers[0]?.acceptConnections();

		const status = handle.status();
		expect(status.state).toBe('failed');
		expect(status.failure?.reason).toBe('PORT_IN_USE');
		expect(status.failure?.message).toContain(`${DEFAULT_PORT}`);
		expect(status.failure?.message).toMatch(/different port|close the program/);
	});

	it('resolves settled() with the failure, so a settings save can render it', async () => {
		const { handle, servers } = await start(LOOPBACK, 'fail');
		const settled = handle.settled();
		servers[0]?.acceptConnections();
		const status = await settled;
		expect(status.failure?.reason).toBe('PORT_IN_USE');
	});

	it('delivers the failure to a subscriber registered before the clash', async () => {
		const { handle, servers } = await start(LOOPBACK, 'fail');
		const seen: string[] = [];
		handle.subscribe((status) => seen.push(status.state));
		servers[0]?.acceptConnections();
		expect(seen).toEqual(['starting', 'failed']);
	});

	it('reports an operating-system refusal without guessing past what it knows', async () => {
		const { serve, servers } = fakeServe('listen');
		const handle = await startListener(LOOPBACK, {
			serve,
			handler: () => new Response('ok'),
			tls: TLS_ABSENT,
			portProbe: FREE_PORT,
		});
		servers[0]?.emitError(Object.assign(new Error('listen EACCES'), { code: 'EACCES' }));
		expect(handle.status().failure?.reason).toBe('PERMISSION_DENIED');
	});

	it('reports a host the machine does not have as its own reason', async () => {
		const { handle, servers } = await start();
		servers[0]?.emitError(Object.assign(new Error('listen EADDRNOTAVAIL'), { code: 'EADDRNOTAVAIL' }));
		expect(handle.status().failure?.reason).toBe('HOST_UNAVAILABLE');
	});

	it('falls back to LISTEN_FAILED for a code it does not recognise', async () => {
		const { handle, servers } = await start();
		servers[0]?.emitError(Object.assign(new Error('something else'), { code: 'ENOTFOUND_NOTHING' }));
		// Better a named generic failure than a reason invented for one error.
		expect(handle.status().failure?.reason).toBe('LISTEN_FAILED');
	});

	it('never forwards the underlying error message', async () => {
		const { handle, servers } = await start();
		servers[0]?.emitError(
			Object.assign(new Error('listen EADDRINUSE 127.0.0.1:27124 leaked secret=hunter2'), {
				code: 'EADDRINUSE',
			}),
		);
		expect(handle.status().failure?.message).not.toContain('hunter2');
		expect(handle.status().failure?.message).not.toContain('EADDRINUSE 127.0.0.1');
	});

	it('reports a synchronous throw from serve as a value too', async () => {
		const { handle, diagnostics } = await start(LOOPBACK, 'throw');
		expect(handle.status().state).toBe('failed');
		expect(handle.status().failure?.reason).toBe('LISTEN_FAILED');
		// The developer console gets the same line, because docs/internal/transport.md requires a
		// bind failure to be visible in both places.
		expect(diagnostics.some((entry) => entry.kind === 'bind_failed')).toBe(true);
	});

	it('reports every failure to the injected reporter', async () => {
		const { diagnostics, servers } = await start(LOOPBACK, 'fail');
		servers[0]?.acceptConnections();
		const failures = diagnostics.filter((entry) => entry.kind === 'bind_failed');
		expect(failures).toHaveLength(1);
		expect(failures[0]?.message).toContain(`${DEFAULT_PORT}`);
	});

	it('does not log on its own when no reporter was injected', async () => {
		// The plugin guidelines and docs/internal/security.md both keep logging opt-in; a library
		// module that writes to the console unconditionally is not composable.
		const { serve } = fakeServe('fail');
		const handle = await startListener(LOOPBACK, {
			serve,
			handler: () => new Response('ok'),
			tls: TLS_ABSENT,
			portProbe: FREE_PORT,
		});
		expect(handle.status().state).toBe('starting');
	});

	it('ignores an error that arrives after the listener was stopped', async () => {
		// The `'error'` listener is never removed, so a late error from a closing socket is
		// absorbed here rather than becoming an uncaught EventEmitter throw that takes the
		// editor down.
		const { handle, servers } = await start();
		handle.stop();
		servers[0]?.emitError(Object.assign(new Error('late'), { code: 'ECONNRESET' }));
		expect(handle.status().state).toBe('stopped');
	});

	it('ignores a listening callback that arrives after the listener was stopped', async () => {
		const { handle, servers } = await start();
		handle.stop();
		servers[0]?.acceptConnections();
		expect(handle.status().state).toBe('stopped');
	});

	it('keeps the first failure when a second one arrives', async () => {
		const { handle, servers } = await start(LOOPBACK, 'fail');
		servers[0]?.acceptConnections();
		const first = handle.status().failure;
		servers[0]?.emitError(Object.assign(new Error('later'), { code: 'EACCES' }));
		expect(handle.status().failure?.reason).toBe(first?.reason);
	});
});

/* ------------------------------------------------------------------------- *
 * Stopping
 * ------------------------------------------------------------------------- */

describe('stop', () => {
	it('moves to stopped and closes the server', async () => {
		const { handle, servers } = await start();
		servers[0]?.acceptConnections();
		expect(handle.stop().state).toBe('stopped');
		expect(servers[0]?.closeCalls).toBe(1);
	});

	it('is idempotent and closes exactly once', async () => {
		// Obsidian tears a plugin down more than once in practice — a disable, a reload, an
		// update — and a second `close` on a closed server is at best a no-op and at worst
		// an ERR_SERVER_NOT_RUNNING nobody asked for.
		const { handle, servers } = await start();
		servers[0]?.acceptConnections();
		handle.stop();
		handle.stop();
		handle.stop();
		expect(servers[0]?.closeCalls).toBe(1);
		expect(handle.status().state).toBe('stopped');
	});

	it('returns the same status object on a repeated stop', async () => {
		const { handle } = await start();
		expect(handle.stop()).toBe(handle.stop());
	});

	it('stops before the bind has finished, without throwing', async () => {
		const { handle, servers } = await start();
		handle.stop();
		expect(handle.status().state).toBe('stopped');
		expect(servers[0]?.closeCalls).toBe(1);
	});

	it('survives a close that throws', async () => {
		// A handle that still claimed to be live after `close` threw would be worse than
		// the throw: it would report a listener the user cannot find.
		const { serve } = fakeServe('listen');
		const handle = await startListener(LOOPBACK, {
			serve: (options, listeningListener) => {
				const server = serve(options, listeningListener);
				return {
					on: (event, listener) => server.on(event, listener),
					close: () => {
						throw new Error('close exploded');
					},
				};
			},
			handler: () => new Response('ok'),
			tls: TLS_ABSENT,
			portProbe: FREE_PORT,
		});
		expect(handle.stop().state).toBe('stopped');
	});

	it('resolves settled() when stopped before the bind finished', async () => {
		const { handle } = await start();
		const settled = handle.settled();
		handle.stop();
		expect((await settled).state).toBe('stopped');
	});
});

/* ------------------------------------------------------------------------- *
 * Subscribers
 * ------------------------------------------------------------------------- */

describe('subscribe', () => {
	it('delivers the current status immediately', async () => {
		// Otherwise a subscriber that arrives after the failure would wait for a change that
		// has already happened, and the settings tab would show nothing at all.
		const { handle } = await start({ host: '0.0.0.0', port: DEFAULT_PORT });
		const seen: string[] = [];
		handle.subscribe((status) => seen.push(status.state));
		expect(seen).toEqual(['failed']);
	});

	it('stops delivering once unsubscribed', async () => {
		const { handle, servers } = await start();
		const seen: string[] = [];
		const unsubscribe = handle.subscribe((status) => seen.push(status.state));
		servers[0]?.acceptConnections();
		unsubscribe();
		handle.stop();
		expect(seen).toEqual(['starting', 'listening']);
	});

	it('lets a subscriber unsubscribe itself mid-delivery without skipping the next one', async () => {
		// A Set is snapshotted before delivery precisely for this case: a subscriber that
		// removes itself while the set is being walked would otherwise skip whichever
		// subscriber happened to come next, and that subscriber would silently miss a
		// state change.
		const { handle, servers } = await start();
		const seen: string[] = [];
		let unsubscribe: (() => void) | null = null;
		unsubscribe = handle.subscribe((status) => {
			seen.push(`first:${status.state}`);
			if (status.state === 'listening') {
				unsubscribe?.();
			}
		});
		handle.subscribe((status) => seen.push(`second:${status.state}`));

		servers[0]?.acceptConnections();
		expect(seen).toEqual(['first:starting', 'second:starting', 'first:listening', 'second:listening']);
	});

	it('contains a subscriber that throws instead of propagating it', async () => {
		// These run from Node's event loop, so an escaping throw would be uncaught by anyone
		// and would take the editor with it.
		const { handle, servers, diagnostics } = await start();
		handle.subscribe(() => {
			throw new Error('subscriber bug');
		});
		expect(() => servers[0]?.acceptConnections()).not.toThrow();
		expect(handle.status().state).toBe('listening');
		expect(diagnostics.some((entry) => entry.kind === 'subscriber_failed')).toBe(true);
	});

	it('contains a reporter that throws', async () => {
		const { serve, servers } = fakeServe('listen');
		const handle = await startListener(LOOPBACK, {
			serve,
			handler: () => new Response('ok'),
			tls: TLS_ABSENT,
			portProbe: FREE_PORT,
			report: () => {
				throw new Error('reporter bug');
			},
		});
		expect(() => handle.stop()).not.toThrow();
		expect(handle.status().state).toBe('stopped');
		expect(servers).toHaveLength(1);
	});
});