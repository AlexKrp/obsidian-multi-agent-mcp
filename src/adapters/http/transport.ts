/**
 * The transport validator: may this plugin listen on this address?
 *
 * ## Why this file exists at all
 *
 * docs/internal/transport.md's rule — "a non-loopback bind is refused unless TLS is enabled" —
 * would be satisfied by a comment in the settings tab, and would stop being true the
 * first time somebody typed a different host. Convention does not survive contact with
 * a settings UI, so the rule lives here, in a function that is called on every proposed
 * binding and covered by a test.
 *
 * The reference project's version of this was a `console.error` on a port clash
 * (AGENTS.md, "Do not repeat"), which produced the worst possible outcome: the plugin
 * looked loaded and there was no server. A validator that returns a *reason* is the
 * opposite of that, and the whole design of this module follows from it.
 *
 * ## The model is exposure, not scheme
 *
 * Cleartext HTTP on loopback is acceptable because that traffic cannot be sniffed
 * off-host (docs/internal/security.md, "Transport exposure"). A listener another machine can
 * reach is not acceptable, and TLS does not exist yet. So *every* non-loopback bind is
 * refused today, and that is not a placeholder: `exposurePermitted` is the one place
 * that decides, and when TLS lands it flips without this module being restructured.
 *
 * ## Nothing here resolves, listens, or binds
 *
 * This module imports nothing at all — including not `obsidian` and not `node:net` — and
 * performs no I/O. In particular `classifyHost` never resolves a name: a DNS lookup in a
 * settings callback is a network call on the editor's one event loop, and its answer
 * could change between validation and bind. A hostname is therefore classified by what
 * it *is*, not by where it points, which is the conservative direction: an unrecognised
 * name is refused rather than trusted.
 *
 * The one exception is the injected `PortProbe`, which the composition supplies. That is
 * a port, not a live dependency, and it is what lets the occupancy check be real without
 * this module opening a socket.
 *
 * ## Why the result is a value and not a boolean
 *
 * `if (!valid)` throws away the only thing the caller needs. Every refusal here carries
 * a stable reason code *and* a sentence written for a human reading a settings row —
 * the `validate` callback of Obsidian's declarative settings control takes exactly that
 * shape and renders the returned string inline, so the message is the feature, not
 * decoration. See `AgenticObsidianSettingTab.getSettingDefinitions` in `src/settings.ts`.
 */

/* ------------------------------------------------------------------------- *
 * Published defaults
 * ------------------------------------------------------------------------- */

/**
 * The default bind address.
 *
 * Loopback, because that is the address whose traffic cannot be sniffed off-host and
 * the one the exposure model is built around. docs/internal/transport.md, "Settings".
 */
export const DEFAULT_BINDING_HOST = '127.0.0.1';

/** The default port, shared by both surfaces: there is one socket, not two. */
export const DEFAULT_PORT = 27124;

/** The lowest a TCP port number may be. Below this there is no port at all. */
export const MIN_PORT = 1;

/**
 * The first unprivileged port.
 *
 * Ports below this need `CAP_NET_BIND_SERVICE` or an administrator account on macOS and
 * Linux, and Obsidian runs as the user's own account, so the operating system refuses
 * the bind. That makes it a *permanent* rule, unlike the exposure rule above: no
 * certificate makes port 80 bindable by a desktop app.
 */
export const PRIVILEGED_PORT_CEILING = 1024;

/** The highest a TCP port number may be, and one past the last usable port. */
export const MAX_PORT = 65535;

/* ------------------------------------------------------------------------- *
 * Host classification
 * ------------------------------------------------------------------------- */

/**
 * How much of the machine a bind address exposes.
 *
 * `wildcard` is a separate value rather than a flavour of `non_loopback` because the two
 * deserve different sentences in a settings row: `0.0.0.0` is what a user reaches for
 * when a port "does not work", and telling them only that it is "non-loopback" would not
 * tell them what they actually did.
 */
export type HostExposure = 'loopback' | 'wildcard' | 'non_loopback';

export interface HostClassification {
	readonly ok: true;
	readonly exposure: HostExposure;
	/** The host exactly as the listener will use it. Never rewritten or normalised. */
	readonly host: string;
	/**
	 * One clause naming *why* the host is classified this way.
	 *
	 * Present so the rule can be read rather than inferred: the settings row can quote
	 * it, and a test can assert that "localhost is loopback" is a decision with a stated
	 * basis rather than a special case somebody will later "clean up".
	 */
	readonly basis: string;
}

export interface HostRejection {
	readonly ok: false;
	readonly reason: 'MALFORMED_HOST';
	/** Written for a settings row: says what is wrong and what to type instead. */
	readonly message: string;
}

export type HostVerdict = HostClassification | HostRejection;

/**
 * One IPv4 octet: `0`–`255`, and no leading zeros.
 *
 * The leading-zero rule is Node's own, from `net.isIPv4`, and matching it exactly is the
 * point. A host this validator calls malformed but Node would have bound produces a message
 * that contradicts the bind; a host Node rejects but this validator blesses is worse still,
 * because nothing would check it again.
 */
const IPV4_OCTET = /^(0|[1-9][0-9]{0,2})$/;

/** A DNS label: alphanumerics and interior hyphens, 1–63 characters. RFC 1035. */
const HOSTNAME_LABEL = /^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

/** One IPv6 group: up to four hex digits. */
const IPV6_GROUP = /^[0-9A-Fa-f]{1,4}$/;

/** `::ffff:` followed by a dotted quad — an IPv4-mapped address. */
const IPV4_MAPPED = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/;

/** Only digits and dots, so a malformed dotted quad is not mistaken for a hostname. */
const DOTTED_NUMERIC = /^[0-9.]+$/;

function isIpv4(host: string): boolean {
	const parts = host.split('.');
	return parts.length === 4 && parts.every((part) => IPV4_OCTET.test(part) && Number(part) <= 255);
}

/**
 * Whether a string is a syntactically valid IPv6 address.
 *
 * ## Deliberately narrow, and why narrow is right
 *
 * This answers "is this shaped like an IPv6 address", not "is every RFC 4291 rule
 * satisfied". Anything it rejects is reported `MALFORMED_HOST` and never bound, so a
 * missing case can only produce a refusal — the safe direction. The one form it declines
 * on purpose is a zone-scoped address (`fe80::1%lo0`): the zone is meaningful only on the
 * local host, so accepting it would mean accepting an address whose scope this validator
 * cannot see.
 *
 * The `::` compression appears at most once, each side counts to fewer than eight groups
 * when compressed and exactly eight when not, and an embedded dotted quad counts as the
 * two groups it occupies.
 */
function isIpv6(host: string): boolean {
	if (!host.includes(':')) {
		return false;
	}
	const compression = host.indexOf('::');
	if (compression !== host.lastIndexOf('::')) {
		return false;
	}

	const countGroups = (part: string): number | null => {
		if (part === '') {
			return 0;
		}
		const pieces = part.split(':');
		let total = 0;
		for (const [index, piece] of pieces.entries()) {
			if (index === pieces.length - 1 && piece.includes('.')) {
				if (!isIpv4(piece)) {
					return null;
				}
				total += 2;
				continue;
			}
			if (!IPV6_GROUP.test(piece)) {
				return null;
			}
			total += 1;
		}
		return total;
	};

	const head = countGroups(compression === -1 ? host : host.slice(0, compression));
	const tail = countGroups(compression === -1 ? '' : host.slice(compression + 2));
	if (head === null || tail === null) {
		return false;
	}
	return compression === -1 ? head + tail === 8 : head + tail < 8;
}

function classifyIpv4(host: string): HostExposure {
	if (host === '0.0.0.0') {
		return 'wildcard';
	}
	// The whole of 127.0.0.0/8 is loopback, not just 127.0.0.1.
	if (host.startsWith('127.')) {
		return 'loopback';
	}
	return 'non_loopback';
}

function classifyIpv6(host: string): HostExposure {
	const lower = host.toLowerCase();
	if (lower === '::') {
		return 'wildcard';
	}
	if (lower === '::1') {
		return 'loopback';
	}
	// An IPv4-mapped address routes as the IPv4 address it wraps, so it is classified as
	// that address rather than waved through as "v6, therefore fine" or refused as
	// unrecognised. `::ffff:127.0.0.1` really is loopback; `::ffff:10.0.0.5` really is not.
	const mapped = IPV4_MAPPED.exec(lower);
	const mappedAddress = mapped?.[1];
	if (mappedAddress !== undefined && isIpv4(mappedAddress)) {
		return classifyIpv4(mappedAddress);
	}
	return 'non_loopback';
}

/**
 * Classify a proposed bind address without resolving it.
 *
 * The order is IPv4, then IPv6, then hostname, because `127.0.0.1` and `localhost` are
 * both valid *hostname* strings — testing the hostname grammar first would classify the
 * address we care about most as an opaque name and refuse the default.
 *
 * A hostname is loopback only if it is literally `localhost`. Every other name is
 * `non_loopback`, because deciding otherwise would require a lookup, and a lookup is a
 * network call whose answer could change before the bind happens.
 */
export function classifyHost(rawHost: string): HostVerdict {
	const reject = (detail: string): HostRejection => ({
		ok: false,
		reason: 'MALFORMED_HOST',
		message: `"${rawHost}" is not an address this plugin can bind: ${detail} Use ${DEFAULT_BINDING_HOST} for the default loopback bind, or ::1 written without brackets.`,
	});

	if (rawHost.length === 0) {
		return reject('it is empty.');
	}
	if (rawHost !== rawHost.trim()) {
		return reject(
			rawHost.trim().length === 0
				? 'it contains only whitespace.'
				: 'it has leading or trailing whitespace.',
		);
	}
	if (isIpv4(rawHost)) {
		const exposure = classifyIpv4(rawHost);
		return {
			ok: true,
			exposure,
			host: rawHost,
			basis:
				exposure === 'loopback'
					? 'the whole of 127.0.0.0/8 is loopback, so this address cannot be reached off this machine'
					: 'an IPv4 address that is not in the loopback range, so another machine could reach it',
		};
	}
	if (rawHost.includes(':')) {
		if (!isIpv6(rawHost)) {
			return reject('it is not a valid IPv6 address, and IPv6 is written without brackets here.');
		}
		const exposure = classifyIpv6(rawHost);
		return {
			ok: true,
			exposure,
			host: rawHost,
			basis:
				exposure === 'loopback'
					? 'the IPv6 loopback address ::1, which cannot be reached off this machine'
					: 'an IPv6 address other than ::1, so another machine could reach it',
		};
	}
	if (DOTTED_NUMERIC.test(rawHost)) {
		// RFC 1123 §2.1: the highest-level component of a hostname is not all-numeric, so
		// `192.168.1.256` is not a hostname either. Calling it malformed is the truthful
		// answer; calling it non-loopback would refuse it for the wrong reason.
		return reject('it looks like an IP address but is not a valid one, and a hostname may not be all-numeric.');
	}
	const labels = rawHost.split('.');
	if (rawHost.length > 253 || !labels.every((label) => HOSTNAME_LABEL.test(label))) {
		return reject('it is not a valid host name.');
	}
	if (rawHost.toLowerCase() === 'localhost') {
		return {
			ok: true,
			exposure: 'loopback',
			host: rawHost,
			basis:
				'the reserved name for this machine, accepted as loopback without a DNS lookup; a hosts file that remapped it would be something this validator cannot see',
		};
	}
	return {
		ok: true,
		exposure: 'non_loopback',
		host: rawHost,
		basis:
			'a host name, which this validator refuses to classify as loopback because doing so would mean resolving it',
	};
}

/* ------------------------------------------------------------------------- *
 * The exposure gate
 * ------------------------------------------------------------------------- */

/**
 * Whether a listener may be reachable from another machine.
 *
 * ## This is the single point that loosens when TLS lands
 *
 * Every non-loopback refusal in this module is one call to this function. TLS ships last
 * and additively (docs/internal/transport.md, "TLS arrives last"), so when it arrives this
 * predicate is the thing that changes — the reasons, the messages, the ordering, and
 * every test around them stay. Nothing else in this file consults `tls`, which is
 * asserted directly by `tests/unit/transport.test.ts`.
 *
 * It answers `false` for every input today. That is not an unfinished branch: with no TLS
 * there is no scheme that makes cleartext traffic to another machine safe, so refusing is
 * the correct answer — and the correct answer is the one that ships.
 */
export function exposurePermitted(tls: TlsAvailability): boolean {
	return tls.enabled;
}

/** Whether a TLS listener has been configured. Never a certificate here. */
export interface TlsAvailability {
	readonly enabled: boolean;
}

/**
 * The state of this build: no TLS.
 *
 * A named constant rather than a default parameter, so a caller that forgets to pass TLS
 * state gets a compile error naming the parameter instead of silently inheriting a
 * default that would loosen the gate.
 */
export const TLS_ABSENT: TlsAvailability = Object.freeze({ enabled: false });

/* ------------------------------------------------------------------------- *
 * Ports
 * ------------------------------------------------------------------------- */

/**
 * Is this address already bound?
 *
 * Injected rather than implemented here, for two reasons. A validator that opened a
 * socket to find out would be doing I/O in a settings callback, and the answer would be
 * stale the moment it returned. And "already bound" is only meaningful relative to the
 * asker: the composition must supply a probe that does **not** count this plugin's own
 * listener, or a rebind would refuse the port it is holding. The safe order is stop,
 * validate, start — see docs/internal/transport.md, "Hot application".
 */
export interface PortProbe {
	isTaken(host: string, port: number): boolean | Promise<boolean>;
}

/* ------------------------------------------------------------------------- *
 * The verdict
 * ------------------------------------------------------------------------- */

/**
 * Every way a proposed binding can be refused.
 *
 * A closed list, in the order `validateBinding` can produce them, for the same reason
 * `ERROR_CODES` in `src/types.ts` is a closed list: an open-ended string would let a new
 * refusal invent itself at a call site, and a test cannot enumerate what it does not know
 * exists.
 */
export const TRANSPORT_REFUSAL_REASONS = [
	/** Not an address this plugin can bind: empty, whitespace, or malformed. */
	'MALFORMED_HOST',
	/** A routable address, refused because this build has no TLS. */
	'NON_LOOPBACK_BIND_WITHOUT_TLS',
	/** Every interface, including the LAN one. Refused for the same reason, said differently. */
	'WILDCARD_BIND_WITHOUT_TLS',
	/** Not a whole number, so not a port. */
	'MALFORMED_PORT',
	/** Outside 1–65535. */
	'PORT_OUT_OF_RANGE',
	/** Below 1024, which this process cannot bind without an administrator account. */
	'PRIVILEGED_PORT',
	/** Someone else already holds it. */
	'PORT_IN_USE',
] as const;

export type TransportRefusalReason = (typeof TRANSPORT_REFUSAL_REASONS)[number];

/** The address and port being proposed. Nothing here has been checked yet. */
export interface BindingProposal {
	readonly host: string;
	readonly port: number;
}

export interface BindingAccepted {
	readonly accepted: true;
	readonly host: string;
	readonly port: number;
	readonly exposure: HostExposure;
	/** A sentence a settings row can show unchanged. */
	readonly message: string;
	/**
	 * Present when the occupancy probe could not answer.
	 *
	 * `?: true` rather than `boolean` because "absent" and "present and false" must not
	 * both exist: a reader that tests it is asking whether the check happened. An
	 * inconclusive probe does not block the bind — the bind itself reports a clash as a
	 * visible failure — but the row says so rather than claiming the port is free.
	 */
	readonly port_unverified?: true;
}

export interface BindingRefused {
	readonly accepted: false;
	readonly host: string;
	readonly port: number;
	readonly reason: TransportRefusalReason;
	readonly message: string;
}

/**
 * The result of validating a proposed binding.
 *
 * A discriminated union rather than `{ valid: boolean; … }`, so a caller that ignores
 * the refusal cannot get past `if (!verdict.accepted)` without the refusal fields being
 * in scope. That is the whole point: the reference project's failure was a check whose
 * outcome nothing could see.
 */
export type BindingVerdict = BindingAccepted | BindingRefused;

export interface ValidateBindingOptions {
	readonly tls: TlsAvailability;
	readonly portProbe: PortProbe;
}

function refuse(
	proposal: BindingProposal,
	reason: TransportRefusalReason,
	message: string,
): BindingRefused {
	return { accepted: false, host: proposal.host, port: proposal.port, reason, message };
}

/**
 * May the plugin bind `proposal`?
 *
 * ## The order of the checks, and why it is this order
 *
 * Host, then port. The host decides whether the listener may exist at all — that is the
 * question the exposure model exists to answer — and the port decides whether this
 * particular listener can start. When both are wrong the user is told about the exposure
 * first, because that is the one they cannot fix by choosing a different number.
 *
 * The occupancy probe runs last, and only if the port is otherwise usable: refusing a
 * malformed host without asking the probe means an invalid settings change costs no bind.
 *
 * ## Why it is `async` while doing nothing asynchronous
 *
 * Occupancy cannot be answered synchronously — a real check opens a socket — and a
 * blocking answer would stall the single event loop the user is typing in (AGENTS.md,
 * "Both, for a team of agents"). Every rule here is otherwise pure, and a test can inject a
 * synchronous probe and read the result with a single `await`.
 */
export async function validateBinding(
	proposal: BindingProposal,
	options: ValidateBindingOptions,
): Promise<BindingVerdict> {
	const classification = classifyHost(proposal.host);
	if (!classification.ok) {
		return refuse(proposal, classification.reason, classification.message);
	}

	if (classification.exposure !== 'loopback' && !exposurePermitted(options.tls)) {
		// The one place the TLS flag is consulted. Both reasons below are refused for the
		// same reason and are distinguished only so the settings row can explain what the
		// user actually typed.
		if (classification.exposure === 'wildcard') {
			return refuse(
				proposal,
				'WILDCARD_BIND_WITHOUT_TLS',
				`${proposal.host} listens on every network interface this machine has, including the one your LAN can reach, so other machines could call this API. This build has no TLS, so those requests would cross the network in clear text. Bind ${DEFAULT_BINDING_HOST} instead — if the port seems to "not work" there, another program is already holding it, which is a port problem rather than a reason to widen the bind.`,
			);
		}
		return refuse(
			proposal,
			'NON_LOOPBACK_BIND_WITHOUT_TLS',
			`${proposal.host} would make this listener reachable from other machines on your network, and this build has no TLS, so every request and response would cross the network in clear text. Bind ${DEFAULT_BINDING_HOST} instead, which keeps the API reachable only from this machine. A non-loopback bind becomes available when TLS is enabled; until then it is refused here rather than left to a convention.`,
		);
	}

	if (!Number.isInteger(proposal.port)) {
		return refuse(
			proposal,
			'MALFORMED_PORT',
			`${String(proposal.port)} is not a port number. Enter a whole number from ${PRIVILEGED_PORT_CEILING} to ${MAX_PORT}.`,
		);
	}
	if (proposal.port < MIN_PORT || proposal.port > MAX_PORT) {
		return refuse(
			proposal,
			'PORT_OUT_OF_RANGE',
			`Port ${proposal.port} is outside the range a TCP port can take. Enter a port from ${PRIVILEGED_PORT_CEILING} to ${MAX_PORT}.`,
		);
	}
	if (proposal.port < PRIVILEGED_PORT_CEILING) {
		return refuse(
			proposal,
			'PRIVILEGED_PORT',
			`Port ${proposal.port} is a privileged port: anything below ${PRIVILEGED_PORT_CEILING} needs an administrator account on macOS and Linux, and Obsidian runs as your own account, so the operating system would refuse the bind. Enter a port from ${PRIVILEGED_PORT_CEILING} to ${MAX_PORT}.`,
		);
	}

	let taken = false;
	let unverified = false;
	try {
		taken = await options.portProbe.isTaken(proposal.host, proposal.port);
	} catch {
		// Not "free": "we could not find out". The bind still happens and still reports a
		// clash as a visible failure, so an inconclusive probe must not block a
		// legitimate bind — it must say that the check did not happen.
		unverified = true;
	}

	if (taken) {
		return refuse(
			proposal,
			'PORT_IN_USE',
			`Port ${proposal.port} on ${proposal.host} is already taken, so nothing is listening for this plugin. Another program — or another Obsidian window with this plugin enabled — is holding the port. Enter a different port, or close the program that holds it.`,
		);
	}

	const reach =
		classification.exposure === 'loopback'
			? 'Only programs on this machine can reach it, and its traffic cannot be sniffed off-host.'
			: 'Other machines can reach it over the network, so every request must carry a scoped token, and TLS is what keeps that traffic unreadable in transit.';
	const caveat = unverified
		? ' The port check could not be completed, so the bind itself will decide whether the port is free.'
		: '';

	return {
		accepted: true,
		host: classification.host,
		port: proposal.port,
		exposure: classification.exposure,
		message: `Listening on ${classification.host}:${proposal.port}. ${reach}${caveat}`,
		...(unverified ? { port_unverified: true as const } : {}),
	};
}

/* ------------------------------------------------------------------------- *
 * Notes on the port probe's implementation
 * ------------------------------------------------------------------------- */

/*
 * The real probe is `nodePortProbe` in `listener.ts`, because it opens a socket and this
 * module imports nothing at all — which is what lets every rule above be read and tested
 * with no runtime present. Only the interface is declared here.
 *
 * Two properties of that implementation are load-bearing for the rules above, and both are
 * worth stating where the rules are rather than only where the code is:
 *
 * - It binds the *exact address*, not the bare port number. A process holding
 *   `192.168.1.20:27124` does not stop this plugin binding `127.0.0.1:27124`, so a probe
 *   that asked only "is 27124 in use" would refuse a bind that would have worked.
 * - It reports `EADDRINUSE` and nothing else. A privileged port or a host the machine does
 *   not own is not evidence that a port is occupied, and reporting it as such would be a
 *   guess. Those cases are refused by the rules above before the probe is consulted at
 *   all, and the bind itself reports whatever is left.
 *
 * The test suite never uses the real probe: no test in this repository binds a socket.
 */
