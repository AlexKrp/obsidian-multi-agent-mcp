/**
 * The listener: start and stop the one socket both transports share.
 *
 * ## Why the socket is not created here
 *
 * `serve` from `@hono/node-server` is **injected**. That is not a testing convenience
 * dressed up as a port — it is the only way to satisfy two rules at once. The test suite
 * must never bind a socket (AGENTS.md, "Both, for a team of agents": the editor has one event
 * loop, and a test that listens is a test that can hang the whole run), and a module that
 * cannot open a socket is a module whose "did the bind work?" questions can be answered by
 * reading it. So `src/main.ts` passes the real `serve`; nothing in this repository's
 * tests ever does.
 *
 * ## A bind failure is a value, not an event nobody hears
 *
 * `server.listen()` does not throw when a port is taken. It emits `'error'` on the next
 * tick, so a `try`/`catch` around `serve()` catches nothing and the failure disappears.
 * The reference project's consequence was a plugin that looked loaded with no server
 * (docs/internal/transport.md, "Hot application"). So this module never reports failure by
 * throwing, never by returning `undefined`, and never by returning `null`: `status()` is
 * always a `ListenerStatus`, `settled()` is a promise that resolves rather than rejects,
 * and a refusal by the validator never reaches `serve` at all.
 *
 * ## Nothing escapes asynchronously
 *
 * Two specific hazards, both closed deliberately:
 *
 * 1. A Node `Server` with no `'error'` listener throws when it emits one, and that
 *    throw arrives from the event loop with no stack the plugin can catch — it takes the
 *    editor down. The listener installed here is therefore **never removed**, including
 *    after `stop()`, so a late error from a closing socket is absorbed by the guard rather
 *    than re-opened into an uncaught throw.
 * 2. A subscriber callback that throws would do the same thing, from inside our own code
 *    path. So every subscriber call is contained, and the throw is reported as a
 *    diagnostic instead of being propagated.
 *
 * ## What the caller owes us
 *
 * Stop before rebinding. `validateBinding` refuses a port that is already taken, and this
 * plugin's own listener is holding it while a rebind is being prepared. The composition in
 * `src/main.ts` therefore stops, validates, and starts — in that order — which is also
 * what makes the settings change visible immediately (docs/internal/transport.md, "Hot
 * application").
 */

import { createServer, type AddressInfo } from 'node:net';

import {
	DEFAULT_BINDING_HOST,
	PRIVILEGED_PORT_CEILING,
	validateBinding,
	type BindingProposal,
	type PortProbe,
	type TlsAvailability,
	type TransportRefusalReason,
} from './transport.js';

/* ------------------------------------------------------------------------- *
 * The serve seam
 * ------------------------------------------------------------------------- */

/**
 * The part of the Hono node server this module uses.
 *
 * Structural rather than imported from `@hono/node-server` for the reason in the file
 * header: a test supplies a fake, and the real `serve` is assignable to this signature
 * because every member here is a member it accepts.
 */
export interface StoppableServer {
	/** `close` takes a callback so a refusal arrives as a value rather than an event. */
	close(callback?: (error?: Error) => void): unknown;
	on(event: 'error', listener: (error: unknown) => void): unknown;
}

/**
 * The options the listener hands to `serve`.
 *
 * Only the three members the transport needs. Notably absent: every CORS option. Docs
 * emit no CORS headers at all (docs/internal/transport.md, "CORS is omitted entirely"), and this
 * type is part of that guarantee — there is no seam through which a wildcard could be
 * configured even by accident.
 */
export interface ListenerServeOptions {
	readonly fetch: (request: Request) => Response | Promise<Response>;
	readonly hostname: string;
	readonly port: number;
}

export type ServeFn = (
	options: ListenerServeOptions,
	listeningListener?: (info: AddressInfo) => void,
) => StoppableServer;

/* ------------------------------------------------------------------------- *
 * Status
 * ------------------------------------------------------------------------- */

/**
 * Why a listener is not running.
 *
 * The validator's reasons are reused verbatim rather than mapped onto a parallel list. Two
 * enums for one set of failures is exactly the drift AGENTS.md's "Core + N features" and
 * docs/internal/open-decisions.md's "one contract" rules exist to prevent: a new refusal would have
 * to be added in two places, and the second would be forgotten. The four reasons that only
 * a real bind can produce are added here.
 */
export type BindFailureReason =
	| TransportRefusalReason
	/** The operating system refused the bind. Port 80 without an administrator, usually. */
	| 'PERMISSION_DENIED'
	/** The host is not an address this machine owns. */
	| 'HOST_UNAVAILABLE'
	/** Anything else Node refused, named without forwarding its message. */
	| 'LISTEN_FAILED';

/**
 * A bind failure.
 *
 * `message` is written for a settings row and carries no raw Node text: docs/internal/security.md,
 * "Error hygiene", forbids forwarding a third-party message, and a user needs the port and
 * the remedy, not `listen EADDRINUSE 0.0.0.0:27124`.
 */
export interface BindFailure {
	readonly reason: BindFailureReason;
	readonly message: string;
}

/**
 * `starting` exists because the bind is asynchronous and honesty is cheaper than a lie.
 *
 * Returning `listening` from `startListener` would be a claim about something that has not
 * happened yet, and the first thing that fails is the first thing a user hits: a port
 * clash would appear as a listener that is briefly, wrongly "on".
 */
export type ListenerState = 'starting' | 'listening' | 'failed' | 'stopped';

export interface ListenerStatus {
	readonly state: ListenerState;
	readonly host: string;
	readonly port: number;
	/**
	 * Present exactly when `state` is `'failed'`.
	 *
	 * Absent rather than null on the other arms, for the reason `ContentMeta.next_cursor`
	 * gives in `src/types.ts`: with `exactOptionalPropertyTypes`, `failure?: BindFailure`
	 * means "a failure or nothing", so a reader that writes `status.failure` and checks it
	 * is looking at a real failure. A `null` would invite a client to echo it back.
	 */
	readonly failure?: BindFailure;
}

/** Something the settings tab or the developer console may show. Never a client response. */
export interface ListenerDiagnostic {
	readonly kind:
		| 'bind_started'
		| 'bind_failed'
		| 'stopped'
		| 'stop_error'
		| 'subscriber_failed';
	readonly message: string;
}

/* ------------------------------------------------------------------------- *
 * The handle
 * ------------------------------------------------------------------------- */

/**
 * What the caller holds.
 *
 * Every method is safe to call at any time, in any order, more than once. Nothing here
 * rejects: a caller that forgot to check the outcome gets `status()`, not an unhandled
 * rejection in a promise it forgot to await — which in an Obsidian plugin is how a live
 * server ends up with no explanation.
 */
export interface ListenerHandle {
	readonly host: string;
	readonly port: number;
	/** The current state. Never throws. */
	status(): ListenerStatus;
	/**
	 * Stop listening. Idempotent: the second call is a no-op that returns the same status.
	 *
	 * Synchronous, because `Plugin.onunload()` is synchronous and a teardown that could
	 * not complete there would leave a port held across a plugin reload. The underlying
	 * `close` completes asynchronously, so "stopped" means "this plugin is no longer
	 * listening", not "the socket is closed".
	 */
	stop(): ListenerStatus;
	/**
	 * Resolves on the first terminal state — listening, failed, or stopped — and resolves
	 * immediately if one has already happened.
	 *
	 * This is the value channel for a settings save: `await handle.settled()` and render
	 * `status.failure?.message` if there is one.
	 */
	settled(): Promise<ListenerStatus>;
	/**
	 * Observe state changes, for a failure that arrives after the settings save returned.
	 *
	 * Called once with the current status, then on every change. Returns the unsubscribe
	 * function, so a caller that replaces its own listener does not accumulate them.
	 */
	subscribe(listener: (status: ListenerStatus) => void): () => void;
}

export interface StartListenerOptions {
	readonly serve: ServeFn;
	/** The request handler. `src/main.ts` passes `(request) => app.fetch(request)`. */
	readonly handler: (request: Request) => Response | Promise<Response>;
	readonly tls: TlsAvailability;
	readonly portProbe: PortProbe;
	/** Where a developer-console line goes. Injected so this module never logs itself. */
	readonly report?: (diagnostic: ListenerDiagnostic) => void;
}

function isTerminal(state: ListenerState): boolean {
	return state !== 'starting';
}

/**
 * Read a Node error code without trusting the error's shape.
 *
 * `unknown` in, `string | null` out. This is the boundary where a third-party value
 * becomes typed data, and it never reaches for `message` — see `failureFor`.
 */
function errorCodeOf(error: unknown): string | null {
	if (typeof error !== 'object' || error === null || !('code' in error)) {
		return null;
	}
	const code: unknown = (error as { code?: unknown }).code;
	return typeof code === 'string' ? code : null;
}

/** Node error codes that mean something specific here. Everything else is `LISTEN_FAILED`. */
const ERROR_CODE_REASONS: Readonly<Record<string, BindFailureReason>> = {
	EADDRINUSE: 'PORT_IN_USE',
	EACCES: 'PERMISSION_DENIED',
	EPERM: 'PERMISSION_DENIED',
	EADDRNOTAVAIL: 'HOST_UNAVAILABLE',
	ENOTFOUND: 'HOST_UNAVAILABLE',
	ERR_SOCKET_BAD_PORT: 'PORT_OUT_OF_RANGE',
};

function failureFor(code: string | null, proposal: BindingProposal): BindFailure {
	const reason: BindFailureReason = code === null ? 'LISTEN_FAILED' : ERROR_CODE_REASONS[code] ?? 'LISTEN_FAILED';

	switch (reason) {
		case 'PORT_IN_USE':
			return {
				reason,
				message: `Nothing is listening on ${proposal.host}:${proposal.port}, because port ${proposal.port} is already taken. Another program — or another Obsidian window with this plugin enabled — is holding it. Enter a different port, or close the program that holds it.`,
			};
		case 'PERMISSION_DENIED':
			return {
				reason,
				message: `Nothing is listening: the operating system refused to bind ${proposal.host}:${proposal.port}. A port below ${PRIVILEGED_PORT_CEILING} needs an administrator account on macOS and Linux, and Obsidian runs as your own account; if ${proposal.port} is at or above ${PRIVILEGED_PORT_CEILING}, the platform refused for its own reason and the developer console has the detail.`,
			};
		case 'HOST_UNAVAILABLE':
			return {
				reason,
				message: `Nothing is listening: ${proposal.host} is not an address this machine has. Enter an address this machine owns, or bind ${DEFAULT_BINDING_HOST} for the default loopback listener.`,
			};
		default:
			return {
				reason,
				message: `The listener for ${proposal.host}:${proposal.port} could not be started, so this API is not reachable on that address. Try a different port; the developer console has the detail.`,
			};
	}
}

/**
 * Start a listener, or explain why there is not one.
 *
 * Never throws and never rejects. A refused proposal returns a handle whose status is
 * already `'failed'`, and `serve` is never called — which is the assertion
 * `tests/unit/listener.test.ts` makes about a refused bind: the validator is upstream of
 * the socket, not beside it.
 */
export async function startListener(
	proposal: BindingProposal,
	options: StartListenerOptions,
): Promise<ListenerHandle> {
	const report = options.report ?? ((): void => undefined);
	const emit = (kind: ListenerDiagnostic['kind'], message: string): void => {
		try {
			report({ kind, message });
		} catch {
			// A reporter that throws is its own bug, and letting it out would take the
			// editor down over a console line.
		}
	};

	const verdict = await validateBinding(proposal, {
		tls: options.tls,
		portProbe: options.portProbe,
	});

	const handle = new HandleState(proposal.host, proposal.port, emit);
	if (!verdict.accepted) {
		const failure: BindFailure = { reason: verdict.reason, message: verdict.message };
		handle.fail(failure);
		emit('bind_failed', failure.message);
		return handle;
	}

	let server: StoppableServer;
	try {
		server = options.serve(
			{ fetch: options.handler, hostname: verdict.host, port: verdict.port },
			() => {
				handle.listening();
				emit('bind_started', `Listening on ${verdict.host}:${verdict.port}.`);
			},
		);
	} catch (error) {
		// A synchronous throw is rare but real — an invalid option reaches Node that way.
		// Reported as a value for the same reason as everything else.
		const failure = failureFor(errorCodeOf(error), proposal);
		handle.fail(failure);
		emit('bind_failed', failure.message);
		return handle;
	}

	handle.adopt(server);
	// Attached in the same tick as `serve()` returned, and never removed. Node emits a
	// listen failure on `process.nextTick`, so a listener registered later would miss it;
	// and a `Server` with no `'error'` listener throws when one is emitted, which would
	// take the editor down rather than the socket. The guard inside `handle.fail` absorbs
	// anything that arrives after a stop.
	server.on('error', (error: unknown) => {
		const failure = failureFor(errorCodeOf(error), proposal);
		handle.fail(failure);
		emit('bind_failed', failure.message);
	});

	return handle;
}

/* ------------------------------------------------------------------------- *
 * The handle's internals
 * ------------------------------------------------------------------------- */

/**
 * Mutable state behind the immutable `ListenerHandle`.
 *
 * A class rather than a closure so the transitions are written once and `status` cannot
 * be forged: every mutation goes through `transition`, which is also what keeps
 * `settled()`'s promise in step with the state. It implements `ListenerHandle` and adds
 * the three mutations `startListener` drives; the caller only ever receives the handle
 * type, so the private state stays private.
 */
class HandleState implements ListenerHandle {
	private current: ListenerStatus;
	private server: StoppableServer | null = null;
	private stopped = false;
	private readonly subscribers = new Set<(status: ListenerStatus) => void>();
	private readonly waiting: Array<(status: ListenerStatus) => void> = [];

	constructor(
		readonly host: string,
		readonly port: number,
		private readonly emit: (kind: ListenerDiagnostic['kind'], message: string) => void,
	) {
		this.current = { state: 'starting', host, port };
	}

	adopt(server: StoppableServer): void {
		this.server = server;
	}

	fail(failure: BindFailure): void {
		// Late and repeated failures change nothing: after a stop the socket is gone, and
		// after a failure the status is already the answer. Both would otherwise overwrite
		// a truthful state with a stale one.
		if (isTerminal(this.current.state)) {
			return;
		}
		this.transition({ state: 'failed', host: this.host, port: this.port, failure });
	}

	listening(): void {
		// A `listening` callback that arrives after a stop belongs to a socket nobody is
		// waiting for any more.
		if (isTerminal(this.current.state)) {
			return;
		}
		this.transition({ state: 'listening', host: this.host, port: this.port });
	}

	stop(): ListenerStatus {
		if (this.stopped) {
			return this.current;
		}
		this.stopped = true;

		const server = this.server;
		this.server = null;
		// The state moves first: a `close` that throws must not leave a handle claiming to
		// be live.
		this.transition({ state: 'stopped', host: this.host, port: this.port });

		if (server !== null) {
			try {
				server.close((error?: Error) => {
					if (error !== undefined && errorCodeOf(error) !== 'ERR_SERVER_NOT_RUNNING') {
						// Closing a server that never listened is normal — a bind that failed
						// leaves exactly that — so it is not worth a line. Anything else is.
						this.emit('stop_error', `Closing ${this.host}:${this.port} reported an error.`);
					}
				});
			} catch (error) {
				this.emit('stop_error', `Closing ${this.host}:${this.port} threw: ${errorCodeOf(error) ?? 'no code'}.`);
			}
		}

		this.emit('stopped', `Stopped listening on ${this.host}:${this.port}.`);
		return this.current;
	}

	status(): ListenerStatus {
		return this.current;
	}

	settled(): Promise<ListenerStatus> {
		if (isTerminal(this.current.state)) {
			return Promise.resolve(this.current);
		}
		return new Promise<ListenerStatus>((resolve) => {
			this.waiting.push(resolve);
		});
	}

	subscribe(listener: (status: ListenerStatus) => void): () => void {
		this.subscribers.add(listener);
		this.deliver(listener, this.current);
		return () => {
			this.subscribers.delete(listener);
		};
	}

	private transition(next: ListenerStatus): void {
		this.current = next;
		// Copied before iterating: a subscriber may unsubscribe itself, and mutating a Set
		// while iterating it skips entries.
		for (const subscriber of [...this.subscribers]) {
			this.deliver(subscriber, next);
		}
		if (isTerminal(next.state)) {
			for (const resolve of this.waiting.splice(0)) {
				resolve(next);
			}
		}
	}

	/**
	 * One contained subscriber call.
	 *
	 * These run from Node's event loop, from our own `transition`, so a throw here is
	 * uncaught by anyone and takes the editor with it. Containing it and reporting the
	 * error's *name* keeps a plugin bug from becoming a crash while still naming it.
	 */
	private deliver(listener: (status: ListenerStatus) => void, status: ListenerStatus): void {
		try {
			listener(status);
		} catch (error) {
			const name = error instanceof Error ? error.name : typeof error;
			this.emit('subscriber_failed', `A listener-status subscriber threw ${name} and was ignored.`);
		}
	}
}

/**
 * A real port probe, for the composition in `src/main.ts`.
 *
 * ## What it does
 *
 * Tries to bind the exact address with `exclusive: true` and closes immediately, so it
 * answers "can *this* address hold *this* port" rather than the much weaker "is this port
 * number in use anywhere". That distinction matters: a process holding
 * `192.168.1.20:27124` does not stop this plugin binding `127.0.0.1:27124`, and probing
 * the bare port would refuse a bind that would have worked.
 *
 * Only `EADDRINUSE` counts as taken. Any other failure is not evidence that a port is
 * occupied, and reporting it as such would be a guess; `validateBinding` refuses the
 * privileged and unreachable cases before the probe runs, and the bind itself reports
 * whatever is left.
 *
 * ## Why it lives here rather than in `transport.ts`
 *
 * Because it is I/O. `transport.ts` imports nothing at all, so its rules can be read and
 * tested with no runtime; the socket API belongs to the one module whose subject is
 * sockets. This module's tests inject a fake and never call this — no test in this
 * repository binds a socket.
 */
export function nodePortProbe(): PortProbe {
	return {
		isTaken(host: string, port: number): Promise<boolean> {
			return new Promise<boolean>((resolve) => {
				const probe = createServer();
				const settle = (taken: boolean): void => {
					probe.removeAllListeners();
					resolve(taken);
				};
				probe.once('error', (error: NodeJS.ErrnoException) => {
					settle(error.code === 'EADDRINUSE');
				});
				probe.listen({ host, port, exclusive: true }, () => {
					// Free, and closing is what releases it: a probe that held the port it was
					// asked about would report every subsequent bind as occupied.
					probe.close(() => {
						settle(false);
					});
				});
			});
		},
	};
}