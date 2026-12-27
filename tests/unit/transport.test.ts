import { describe, expect, it } from 'vitest';

import {
	classifyHost,
	DEFAULT_BINDING_HOST,
	DEFAULT_PORT,
	exposurePermitted,
	MAX_PORT,
	PRIVILEGED_PORT_CEILING,
	TLS_ABSENT,
	TRANSPORT_REFUSAL_REASONS,
	validateBinding,
	type BindingProposal,
	type BindingRefused,
	type BindingVerdict,
	type PortProbe,
	type TlsAvailability,
} from '../../src/adapters/http/transport.js';

/**
 * The transport validator.
 *
 * ## What this suite is actually asserting
 *
 * docs/internal/transport.md's exposure model, and specifically that the rule is *enforced* rather
 * than documented: every host that is not loopback is refused while TLS is absent, and the
 * refusal says why in words a user can act on.
 *
 * The two failure modes this repository keeps paying for are both covered here by
 * construction. A check that cannot be observed is not a check, so nothing in these tests
 * asserts only "it was refused" — each refusal also asserts on its reason and on the words,
 * because a refusal the user cannot read is the same outcome as no refusal. And a check
 * that lives in a comment can be deleted by accident, so the exposure rule is exercised
 * against `0.0.0.0`, a LAN address, a public address, and an IPv6 global address rather
 * than one convenient example.
 */

/** A probe that finds everything free, so only the rule under test can refuse. */
const FREE_PORT: PortProbe = { isTaken: () => false };

/** A probe that finds everything occupied. */
const TAKEN_PORT: PortProbe = { isTaken: () => true };

/** Every call the probe received, for asserting *what* it was asked. */
function recordingProbe(taken: boolean): { probe: PortProbe; calls: Array<[string, number]> } {
	const calls: Array<[string, number]> = [];
	return {
		calls,
		probe: {
			isTaken(host: string, port: number) {
				calls.push([host, port]);
				return taken;
			},
		},
	};
}

const LOOPBACK: BindingProposal = { host: DEFAULT_BINDING_HOST, port: DEFAULT_PORT };

async function check(
	proposal: BindingProposal,
	tls: TlsAvailability = TLS_ABSENT,
	portProbe: PortProbe = FREE_PORT,
): Promise<BindingVerdict> {
	return validateBinding(proposal, { tls, portProbe });
}

/**
 * Assert a refusal, and return it.
 *
 * A helper rather than a bare `expect(...).toBe(false)` so that every refusal in this file
 * is required to carry a reason and a message. That requirement is the point: the settings
 * row renders the message, and the reason code is what makes the refusal testable.
 */
function expectRefusal(verdict: BindingVerdict, reason: BindingRefused['reason']): BindingRefused {
	if (verdict.accepted) {
		throw new Error(`expected a refusal with reason ${reason}, but the binding was accepted`);
	}
	expect(verdict.reason).toBe(reason);
	expect(verdict.message.length).toBeGreaterThan(0);
	expect(TRANSPORT_REFUSAL_REASONS).toContain(verdict.reason);
	return verdict;
}

/* ------------------------------------------------------------------------- *
 * Host classification
 * ------------------------------------------------------------------------- */

describe('classifyHost', () => {
	it('treats 127.0.0.1 as loopback', () => {
		const verdict = classifyHost('127.0.0.1');
		expect(verdict.ok).toBe(true);
		if (verdict.ok) {
			expect(verdict.exposure).toBe('loopback');
		}
	});

	it('treats the whole of 127.0.0.0/8 as loopback, not just 127.0.0.1', () => {
		const verdict = classifyHost('127.0.0.53');
		expect(verdict.ok).toBe(true);
		if (verdict.ok) {
			expect(verdict.exposure).toBe('loopback');
			// The basis is asserted, not just the result: a reader must be able to see that
			// this is the whole block on purpose.
			expect(verdict.basis).toContain('127.0.0.0/8');
		}
	});

	it('treats the IPv6 loopback ::1 as loopback', () => {
		const verdict = classifyHost('::1');
		expect(verdict.ok).toBe(true);
		if (verdict.ok) {
			expect(verdict.exposure).toBe('loopback');
		}
	});

	it('treats an IPv4-mapped ::ffff:127.0.0.1 as loopback, because it routes as that address', () => {
		const verdict = classifyHost('::ffff:127.0.0.1');
		expect(verdict.ok).toBe(true);
		if (verdict.ok) {
			expect(verdict.exposure).toBe('loopback');
		}
	});

	it('treats an IPv4-mapped ::ffff:10.0.0.5 as non-loopback, not as "v6, therefore fine"', () => {
		const verdict = classifyHost('::ffff:10.0.0.5');
		expect(verdict.ok).toBe(true);
		if (verdict.ok) {
			expect(verdict.exposure).toBe('non_loopback');
		}
	});

	it('treats localhost as loopback, by name, without resolving it', () => {
		const verdict = classifyHost('localhost');
		expect(verdict.ok).toBe(true);
		if (verdict.ok) {
			expect(verdict.exposure).toBe('loopback');
			// The basis has to admit the limitation. A hosts file that remapped localhost
			// would be invisible here, and pretending otherwise would be the lie this rule
			// exists to avoid.
			expect(verdict.basis).toContain('without a DNS lookup');
		}
	});

	it('accepts localhost in any case', () => {
		const verdict = classifyHost('LOCALHOST');
		expect(verdict.ok).toBe(true);
		if (verdict.ok) {
			expect(verdict.exposure).toBe('loopback');
		}
	});

	it('classifies 0.0.0.0 as a wildcard, which is a distinct verdict from merely non-loopback', () => {
		const verdict = classifyHost('0.0.0.0');
		expect(verdict.ok).toBe(true);
		if (verdict.ok) {
			expect(verdict.exposure).toBe('wildcard');
		}
	});

	it('classifies the IPv6 unspecified address :: as a wildcard', () => {
		const verdict = classifyHost('::');
		expect(verdict.ok).toBe(true);
		if (verdict.ok) {
			expect(verdict.exposure).toBe('wildcard');
		}
	});

	it('classifies every other host name as non-loopback rather than guessing', () => {
		// Every one of these is refused without a lookup. That is the conservative
		// direction, and it is the whole reason no name is resolved.
		for (const host of ['example.com', 'my-vault.local', 'localhost.localdomain', 'api.internal']) {
			const verdict = classifyHost(host);
			expect(verdict.ok).toBe(true);
			if (verdict.ok) {
				expect(verdict.exposure, host).toBe('non_loopback');
			}
		}
	});

	it('rejects an empty host', () => {
		const verdict = classifyHost('');
		expect(verdict.ok).toBe(false);
		if (!verdict.ok) {
			expect(verdict.reason).toBe('MALFORMED_HOST');
			expect(verdict.message).toContain('empty');
		}
	});

	it('rejects a host with surrounding whitespace rather than trimming it', () => {
		// Trimming would be friendlier and would also mean the validator and the bind could
		// be looking at different strings.
		const verdict = classifyHost(' 127.0.0.1 ');
		expect(verdict.ok).toBe(false);
		if (!verdict.ok) {
			expect(verdict.reason).toBe('MALFORMED_HOST');
			expect(verdict.message).toContain('whitespace');
		}
	});

	it('rejects a bracketed IPv6 literal and says brackets are not used here', () => {
		const verdict = classifyHost('[::1]');
		expect(verdict.ok).toBe(false);
		if (!verdict.ok) {
			expect(verdict.reason).toBe('MALFORMED_HOST');
			expect(verdict.message).toContain('brackets');
		}
	});

	it('rejects an out-of-range IPv4 octet as malformed, not as a non-loopback address', () => {
		// 999.999.999.999 is not an address, and RFC 1123 forbids an all-numeric top-level
		// label, so it is not a hostname either. Calling it non-loopback would refuse it
		// for the wrong reason.
		const verdict = classifyHost('999.999.999.999');
		expect(verdict.ok).toBe(false);
		if (!verdict.ok) {
			expect(verdict.reason).toBe('MALFORMED_HOST');
			expect(verdict.message).toContain('IP address');
		}
	});

	it('rejects an IPv4 octet with a leading zero, matching what Node itself accepts', () => {
		const verdict = classifyHost('127.000.000.001');
		expect(verdict.ok).toBe(false);
	});

	it('rejects a malformed IPv6 address', () => {
		for (const host of [':', ':::', '12345::', 'fe80::1%lo0', '1::2::3']) {
			const verdict = classifyHost(host);
			expect(verdict.ok, host).toBe(false);
			if (!verdict.ok) {
				expect(verdict.reason).toBe('MALFORMED_HOST');
			}
		}
	});

	it('accepts well-formed IPv6 addresses that are not loopback', () => {
		for (const host of ['2001:db8::1', 'fe80:0:0:0:0:0:0:1', '2001:0db8:0000:0000:0000:0000:0000:0001']) {
			const verdict = classifyHost(host);
			expect(verdict.ok, host).toBe(true);
			if (verdict.ok) {
				expect(verdict.exposure, host).toBe('non_loopback');
			}
		}
	});

	it('rejects a host name with an empty label or an illegal character', () => {
		for (const host of ['127.0.0.1..2', 'host_name', '-leading-hyphen', 'trailing-hyphen-', 'has space']) {
			const verdict = classifyHost(host);
			expect(verdict.ok, host).toBe(false);
		}
	});

	it('does not rewrite the host it accepts', () => {
		const verdict = classifyHost('LocalHost');
		expect(verdict.ok).toBe(true);
		if (verdict.ok) {
			// Classification may compare case-insensitively; the address handed to the
			// listener must be exactly what the user typed, or the validator and the bind
			// disagree about what is being bound.
			expect(verdict.host).toBe('LocalHost');
		}
	});
});

/* ------------------------------------------------------------------------- *
 * The exposure gate
 * ------------------------------------------------------------------------- */

describe('the exposure gate', () => {
	it('refuses 127.0.0.1 nowhere near the gate: the default bind is simply valid', async () => {
		const verdict = await check(LOOPBACK);
		expect(verdict.accepted).toBe(true);
	});

	it('refuses a LAN address while TLS is absent, naming the exposure model', async () => {
		const refusal = expectRefusal(
			await check({ host: '192.168.1.20', port: DEFAULT_PORT }),
			'NON_LOOPBACK_BIND_WITHOUT_TLS',
		);
		expect(refusal.message).toContain('other machines');
		expect(refusal.message).toContain('clear text');
		expect(refusal.message).toContain(DEFAULT_BINDING_HOST);
	});

	it('refuses a public address while TLS is absent, with the same reason', async () => {
		const refusal = expectRefusal(
			await check({ host: '93.184.216.34', port: DEFAULT_PORT }),
			'NON_LOOPBACK_BIND_WITHOUT_TLS',
		);
		expect(refusal.message).toContain(DEFAULT_BINDING_HOST);
	});

	it('refuses a global IPv6 address while TLS is absent', async () => {
		expectRefusal(await check({ host: '2001:db8::1', port: DEFAULT_PORT }), 'NON_LOOPBACK_BIND_WITHOUT_TLS');
	});

	it('refuses 0.0.0.0 and explains what 0.0.0.0 actually does', async () => {
		// The one that matters most in practice: this is the address a user reaches for
		// when a port "does not work", and a message saying only "non-loopback" would not
		// tell them what they had just done.
		const refusal = expectRefusal(await check({ host: '0.0.0.0', port: DEFAULT_PORT }), 'WILDCARD_BIND_WITHOUT_TLS');
		expect(refusal.message).toContain('every network interface');
		expect(refusal.message).toContain('LAN');
		expect(refusal.message).toContain(DEFAULT_BINDING_HOST);
		expect(refusal.message).toContain('port');
	});

	it('gives the wildcard its own reason rather than folding it into the general one', () => {
		// Two reasons for one condition sounds like duplication, and it is deliberate: the
		// remedy for "reachable from my LAN" and the remedy for "I bound every interface"
		// are different sentences, and the settings row has to be able to tell them apart.
		expect(TRANSPORT_REFUSAL_REASONS).toContain('NON_LOOPBACK_BIND_WITHOUT_TLS');
		expect(TRANSPORT_REFUSAL_REASONS).toContain('WILDCARD_BIND_WITHOUT_TLS');
		expect(TRANSPORT_REFUSAL_REASONS).not.toContain('NON_LOOPBACK_BIND');
	});

	it('has no wildcard acceptance rule: 0.0.0.0 is never treated as loopback', async () => {
		for (const host of ['0.0.0.0', '::']) {
			expect(expectRefusal(await check({ host, port: DEFAULT_PORT }), 'WILDCARD_BIND_WITHOUT_TLS')).toBeTruthy();
		}
	});

	it('allows a non-loopback bind once TLS is enabled, and says what changed', async () => {
		const verdict = await check({ host: '192.168.1.20', port: DEFAULT_PORT }, { enabled: true });
		expect(verdict.accepted).toBe(true);
		if (verdict.accepted) {
			expect(verdict.exposure).toBe('non_loopback');
			// The accepted message must state the exposure rather than imply safety: a
			// listener other machines can reach is a different thing from one they cannot.
			expect(verdict.message).toContain('Other machines can reach it');
			expect(verdict.message).toContain('scoped token');
		}
	});

	it('decides the exposure rule in exactly one place', () => {
		// The point of this assertion is structural. When TLS lands, `exposurePermitted` is
		// the one function that changes; if this test needs editing then the rule had been
		// decided somewhere else as well, and the loosening would not be additive.
		expect(exposurePermitted(TLS_ABSENT)).toBe(false);
		expect(exposurePermitted({ enabled: true })).toBe(true);
	});

	it('keeps refusing loopback-adjacent failures when TLS is on, so TLS loosens only one thing', async () => {
		// If enabling TLS silently accepted privileged ports or malformed hosts, then TLS
		// would have loosened more than the exposure rule and the additive claim in
		// docs/internal/transport.md would be false.
		const tls = { enabled: true };
		expectRefusal(await check({ host: 'not a host', port: DEFAULT_PORT }, tls), 'MALFORMED_HOST');
		expectRefusal(await check(LOOPBACK, tls, TAKEN_PORT), 'PORT_IN_USE');
		expectRefusal(await check({ host: '127.0.0.1', port: 80 }, tls), 'PRIVILEGED_PORT');
	});

	it('still refuses the wildcard with TLS off, by the same gate rather than a second rule', async () => {
		// If the wildcard had an unconditional rule of its own, then TLS landing would not
		// be the single change the docs promise. It is the same gate, with a different
		// message.
		expect(exposurePermitted(TLS_ABSENT)).toBe(false);
		expectRefusal(await check({ host: '0.0.0.0', port: DEFAULT_PORT }), 'WILDCARD_BIND_WITHOUT_TLS');
	});
});

/* ------------------------------------------------------------------------- *
 * Ports
 * ------------------------------------------------------------------------- */

describe('validateBinding port rules', () => {
	it('accepts the documented default port', async () => {
		const verdict = await check(LOOPBACK);
		expect(verdict.accepted).toBe(true);
		if (verdict.accepted) {
			expect(verdict.port).toBe(27124);
		}
	});

	it('refuses a non-integer port and says what to enter instead', async () => {
		for (const port of [27124.5, Number.NaN, Number.POSITIVE_INFINITY]) {
			const refusal = expectRefusal(
				await check({ host: DEFAULT_BINDING_HOST, port }),
				'MALFORMED_PORT',
			);
			expect(refusal.message).toContain('whole number');
		}
	});

	it('refuses a port outside the TCP range', async () => {
		for (const port of [0, -1, MAX_PORT + 1]) {
			const refusal = expectRefusal(
				await check({ host: DEFAULT_BINDING_HOST, port }),
				'PORT_OUT_OF_RANGE',
			);
			expect(refusal.message).toContain('range a TCP port can take');
		}
	});

	it('accepts the first and last ports a normal user may bind', async () => {
		for (const port of [PRIVILEGED_PORT_CEILING, MAX_PORT]) {
			const verdict = await check({ host: DEFAULT_BINDING_HOST, port });
			expect(verdict.accepted, `port ${port}`).toBe(true);
		}
	});

	it('refuses a privileged port, which no certificate could fix', async () => {
		const refusal = expectRefusal(await check({ host: DEFAULT_BINDING_HOST, port: 80 }), 'PRIVILEGED_PORT');
		expect(refusal.message).toContain('administrator');
		expect(refusal.message).toContain('Obsidian runs as your own account');
		expect(refusal.message).toContain(`${PRIVILEGED_PORT_CEILING}`);
	});

	it('refuses an occupied port, naming the port and the way out', async () => {
		const refusal = expectRefusal(await check(LOOPBACK, TLS_ABSENT, TAKEN_PORT), 'PORT_IN_USE');
		expect(refusal.message).toContain('27124');
		expect(refusal.message).toContain('Another program');
		expect(refusal.message).toContain('different port');
	});

	it('asks the probe about the exact address, not the bare port number', async () => {
		// A process holding 192.168.1.20:27124 does not stop this plugin binding
		// 127.0.0.1:27124, so a probe that asked only about the number would refuse a bind
		// that would have worked.
		const { probe, calls } = recordingProbe(false);
		await check({ host: '127.0.0.1', port: 40000 }, TLS_ABSENT, probe);
		expect(calls).toEqual([['127.0.0.1', 40000]]);
	});

	it('does not consult the probe at all when the host is already refused', async () => {
		// An invalid settings change should cost no socket.
		const { probe, calls } = recordingProbe(false);
		expectRefusal(await check({ host: '192.168.1.20', port: 40000 }, TLS_ABSENT, probe), 'NON_LOOPBACK_BIND_WITHOUT_TLS');
		expect(calls).toEqual([]);
	});

	it('accepts a bind whose port check could not be completed, and says the check did not happen', async () => {
		// Blocking the bind on an inconclusive probe would be a false refusal; claiming the
		// port is free would be a false answer. The bind still runs and still reports a
		// clash visibly, so the honest middle is "accepted, and the check did not happen".
		const failing: PortProbe = {
			isTaken: () => {
				throw new Error('probe unavailable');
			},
		};
		const verdict = await check(LOOPBACK, TLS_ABSENT, failing);
		expect(verdict.accepted).toBe(true);
		if (verdict.accepted) {
			expect(verdict.port_unverified).toBe(true);
			expect(verdict.message).toContain('could not be completed');
		}
	});

	it('does not claim the port was checked when it was not', async () => {
		const verdict = await check(LOOPBACK);
		expect(verdict.accepted).toBe(true);
		if (verdict.accepted) {
			// Absent, never `false`: "present and false" and "absent" must not both exist,
			// or a reader cannot tell whether the check happened.
			expect('port_unverified' in verdict).toBe(false);
			expect(verdict.message).not.toContain('could not be completed');
		}
	});

	it('checks the host before the port', async () => {
		// A user who set both wrong is told about the exposure first, because that is the
		// one they cannot fix by choosing a different number.
		const refusal = expectRefusal(await check({ host: '10.0.0.5', port: 80 }), 'NON_LOOPBACK_BIND_WITHOUT_TLS');
		expect(refusal.host).toBe('10.0.0.5');
		expect(refusal.port).toBe(80);
	});
});

/* ------------------------------------------------------------------------- *
 * What the settings row needs
 * ------------------------------------------------------------------------- */

describe('the refusal message', () => {
	it('names the remedy for every refusal, not only the state of the problem', async () => {
		// "Port 80 is invalid" tells a user nothing. Each message has to say what to type,
		// because the settings row is the only place they will ever read it.
		const cases: Array<[BindingProposal, string]> = [
			[{ host: '192.168.1.20', port: DEFAULT_PORT }, DEFAULT_BINDING_HOST],
			[{ host: '0.0.0.0', port: DEFAULT_PORT }, DEFAULT_BINDING_HOST],
			[{ host: 'not a host', port: DEFAULT_PORT }, DEFAULT_BINDING_HOST],
			[{ host: DEFAULT_BINDING_HOST, port: 80 }, `${PRIVILEGED_PORT_CEILING}`],
			[{ host: DEFAULT_BINDING_HOST, port: 99999 }, `${PRIVILEGED_PORT_CEILING}`],
			[{ host: DEFAULT_BINDING_HOST, port: Number.NaN }, `${PRIVILEGED_PORT_CEILING}`],
		];
		for (const [proposal, remedy] of cases) {
			const verdict = await check(proposal);
			if (verdict.accepted) {
				throw new Error(`expected ${proposal.host}:${proposal.port} to be refused`);
			}
			expect(verdict.reason).toBeDefined();
			expect(verdict.message).toContain(remedy);
		}
	});

	it('names the remedy when the port is occupied', async () => {
		const refusal = expectRefusal(await check(LOOPBACK, TLS_ABSENT, TAKEN_PORT), 'PORT_IN_USE');
		expect(refusal.message).toMatch(/different port|close the program/);
	});

	it('echoes the proposed host and port so the row can name what was rejected', async () => {
		const refusal = expectRefusal(
			await check({ host: '10.1.2.3', port: 32000 }),
			'NON_LOOPBACK_BIND_WITHOUT_TLS',
		);
		expect(refusal.host).toBe('10.1.2.3');
		expect(refusal.port).toBe(32000);
	});

	it('has one reason per failure mode and no others', () => {
		// An open-ended reason would let a refusal invent itself at a call site, and a test
		// cannot enumerate what it does not know exists.
		expect(new Set(TRANSPORT_REFUSAL_REASONS).size).toBe(TRANSPORT_REFUSAL_REASONS.length);
		for (const reason of TRANSPORT_REFUSAL_REASONS) {
			expect(typeof reason).toBe('string');
		}
	});
});