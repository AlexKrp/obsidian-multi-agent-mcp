/**
 * Role credentials and the agent sessions opened from them.
 *
 * docs/credentials.md is the design. A person creates a **role** in settings, and only its hash
 * is saved. An agent exchanges it for a **session**, which lives in memory and is the only thing
 * that can touch the vault. A session is checked against its role on every request, so revoking
 * or expiring the role ends it without anything having to notify it.
 *
 * In core because HTTP and MCP must agree on who a caller is.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

import { ApiError } from '../../errors.js';
import { isScope, type Scope } from './scopes.js';
import { requireFolder, requireScopes, type SessionLimit } from './session-limit.js';

export type Role = 'reader' | 'writer';
/** What a session asks for. `write` is everything the one who opens it may pass on. */
export type Rights = 'read' | 'write';

const READER_SCOPES: readonly Scope[] = ['vault:read', 'metadata:read', 'search:read', 'links:read'];

export const ROLE_SCOPES: Readonly<Record<Role, readonly Scope[]>> = {
	reader: READER_SCOPES,
	writer: [...READER_SCOPES, 'vault:create', 'vault:update', 'vault:delete', 'metadata:write'],
};

export const ROLE_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;
/** Counted from last use, so one long agent run stays one session. */
export const SESSION_IDLE_MS = 60 * 60 * 1000;
/** Room for a team whose short agents come and go. Each may hold 20 plans, and only three scans run at once. */
export const MAX_SESSIONS_PER_ROLE = 30;
/** At the cap, a session unused this long gives way to a new one. */
export const SESSION_STALE_MS = 10 * 60 * 1000;

/** A role credential as saved in plugin data. That file may sync, so it never holds a token. */
export interface RoleCredential {
	readonly id: string;
	readonly token_hash: string;
	/** Display only: enough to tell two tokens apart, useless for logging in. */
	readonly prefix: string;
	readonly label: string;
	readonly role: Role;
	/** Copied from the role at creation, so a later change to a role never widens a token. */
	readonly scopes: readonly Scope[];
	readonly issued_at: number;
	readonly last_used_at: number | null;
	readonly expires_at: number | null;
}

/** Who a token belongs to, as both adapters need to know it. */
export interface CredentialIdentity {
	readonly credentialId: string;
	/** The role credential behind a session; null on a role credential itself. */
	readonly parentId: string | null;
	readonly label: string;
	readonly tier: 'scoped' | 'session';
	readonly scopes: readonly Scope[];
	readonly expiresAt: number | null;
	/** What this session may not do although its credential may. Null when it may do all of it. */
	readonly limit: SessionLimit | null;
}

/** One live session, as the settings tab shows it. */
export interface LiveSession {
	readonly id: string;
	readonly parentId: string;
	/** The role credential's label. */
	readonly label: string;
	/** What the client called itself. An untrusted hint, never used to decide anything. */
	readonly name: string | null;
	/** The session of the agent that opened this one for another agent. Null when it was opened with the role. */
	readonly openedBy: string | null;
	readonly scopes: readonly Scope[];
	readonly limit: SessionLimit | null;
	readonly openedAt: number;
	readonly lastUsedAt: number;
	readonly expiresAt: number;
	readonly reads: number;
	readonly writes: number;
	readonly lastNote: string | null;
}

interface StoredSession {
	readonly id: string;
	readonly tokenHash: string;
	readonly parentId: string;
	readonly name: string | null;
	readonly openedBy: string | null;
	readonly rights: Rights;
	readonly folder: string | null;
	readonly openedAt: number;
	lastUsedAt: number;
	reads: number;
	writes: number;
	lastNote: string | null;
}

/** Where role credentials are saved. Read live, never cached, so a revocation is immediate. */
export interface RoleStorage {
	read(): readonly RoleCredential[];
	write(credentials: readonly RoleCredential[]): Promise<void>;
}

function newId(kind: 'cred' | 'sess'): string {
	return `${kind}_${randomBytes(8).toString('hex')}`;
}

function newToken(): string {
	return `aic_${randomBytes(32).toString('base64url')}`;
}

function hashOf(token: string): string {
	return createHash('sha256').update(token, 'utf8').digest('hex');
}

function sameHash(left: string, right: string): boolean {
	return timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'));
}

function isTimeOrNull(value: unknown): value is number | null {
	return value === null || (typeof value === 'number' && Number.isFinite(value));
}

function isRoleCredential(value: unknown): value is RoleCredential {
	if (typeof value !== 'object' || value === null) {
		return false;
	}
	const record = value as Partial<Record<keyof RoleCredential, unknown>>;
	return (
		typeof record.id === 'string' &&
		typeof record.token_hash === 'string' &&
		/^[0-9a-f]{64}$/.test(record.token_hash) &&
		typeof record.prefix === 'string' &&
		typeof record.label === 'string' &&
		(record.role === 'reader' || record.role === 'writer') &&
		Array.isArray(record.scopes) &&
		record.scopes.every(isScope) &&
		typeof record.issued_at === 'number' &&
		isTimeOrNull(record.last_used_at) &&
		isTimeOrNull(record.expires_at)
	);
}

/**
 * The usable records in a saved list.
 *
 * A malformed one is dropped, not repaired: reading a missing expiry as "never expires" would
 * turn a damaged file into a permanent credential.
 */
export function parseRoleCredentials(value: unknown): readonly RoleCredential[] {
	return Array.isArray(value) ? value.filter(isRoleCredential) : [];
}

export class CredentialStore {
	private readonly openSessions = new Map<string, StoredSession>();

	constructor(
		private readonly storage: RoleStorage,
		private readonly now: () => number,
	) {}

	/** Create a role credential. The token is returned here once and is not recoverable. */
	async createRole(input: {
		readonly label: string;
		readonly role: Role;
		readonly neverExpires: boolean;
	}): Promise<{ readonly credential: RoleCredential; readonly token: string }> {
		const token = newToken();
		const issuedAt = this.now();
		const credential: RoleCredential = {
			id: newId('cred'),
			token_hash: hashOf(token),
			prefix: token.slice(0, 8),
			label: input.label,
			role: input.role,
			scopes: ROLE_SCOPES[input.role],
			issued_at: issuedAt,
			last_used_at: null,
			expires_at: input.neverExpires ? null : issuedAt + ROLE_LIFETIME_MS,
		};
		await this.storage.write([...this.storage.read(), credential]);
		return { credential, token };
	}

	/** Revoke a role credential, and with it every session it opened. */
	async revokeRole(id: string): Promise<void> {
		await this.storage.write(this.storage.read().filter((role) => role.id !== id));
	}

	/** Who holds this token, or `null`. Counts as a use, which keeps a session alive. */
	identify(token: string | null): Promise<CredentialIdentity | null> {
		return Promise.resolve(token === null ? null : this.lookUp(hashOf(token)));
	}

	/**
	 * Who holds this session id, given the role credential it must belong to.
	 *
	 * For MCP, where the id is a name and the role credential is the proof. An id that is missing,
	 * ended, or another role's yields the role itself: it holds no vault access, and a refusal is
	 * then journalled under the role that made it. A match counts as a use.
	 */
	identifySession(roleId: string, sessionId: string | null): CredentialIdentity | null {
		const found = this.live().find(([session]) => session.id === sessionId && session.parentId === roleId);
		return found === undefined ? this.roleIdentity(roleId) : this.useSession(...found);
	}

	/**
	 * Open a session with a role credential, or with a session, for another agent. The second kind never
	 * holds more than the first, cannot delete, opens no others, and ends with it. At the cap, the
	 * stalest session is ended to make room.
	 *
	 * @throws ApiError `AUTH_REQUIRED` when the opener ended after the login check, `PERMISSION_DENIED`
	 * when it asks for more than it may pass on, and `RATE_LIMITED` when its role already has as many live
	 * sessions as it may and all are in use.
	 */
	open(
		openerId: string,
		name: string | null,
		asked: { readonly rights?: Rights | undefined; readonly folder?: string | undefined } = {},
	): { readonly session: LiveSession; readonly token: string } {
		const [opener, itsRole] = this.live().find(([each]) => each.id === openerId) ?? [null, this.liveRole(openerId)];
		if (itsRole === undefined) {
			throw new ApiError('AUTH_REQUIRED', 'This credential is no longer valid.');
		}
		const role = itsRole;
		const roleId = role.id;
		const openerLimit = opener === null ? null : this.describe(opener, role).limit;
		if (opener !== null && opener.openedBy !== null) {
			throw new ApiError('PERMISSION_DENIED', 'This session was opened for you by another agent, so it cannot open more. Ask that agent.', {
				retryable: false,
				recovery: { action: 'report_to_orchestrator' },
			});
		}
		const rights = asked.rights ?? (opener === null ? 'write' : 'read');
		if (asked.folder !== undefined && rights === 'read') {
			throw new ApiError('INVALID_ARGUMENT', 'folder limits changes, not reading, so it needs rights to be "write".', {
				retryable: false,
				recovery: { action: 'correct_request_parameters', tool: 'open_session', parameters: { field: 'folder' } },
			});
		}
		if (asked.rights === 'write') {
			requireScopes(['vault:update'], opener === null ? role.scopes : this.scopesOf(opener, role), openerLimit);
		}
		const folder = asked.folder ?? (rights === 'write' ? (openerLimit?.folder ?? null) : null);
		if (folder !== null) {
			requireFolder([`${folder}/any`], openerLimit);
		}
		const now = this.now();
		const siblings = this.sessions().filter((session) => session.parentId === roleId);
		// Of two that are equally stale the newer one goes, because ending an opener ends its whole team.
		const [stalest] = [...siblings].sort((left, right) => left.lastUsedAt - right.lastUsedAt || right.openedAt - left.openedAt);
		if (stalest !== undefined && siblings.length >= MAX_SESSIONS_PER_ROLE) {
			const retryAfterMs = stalest.lastUsedAt + SESSION_STALE_MS - now;
			if (retryAfterMs <= 0) {
				this.end(stalest.id);
			} else {
				throw new ApiError(
					'RATE_LIMITED',
					`This role credential already has ${String(MAX_SESSIONS_PER_ROLE)} live sessions. ` +
						'One gives way after ten minutes unused, or when the user ends it in settings.',
					{
						recovery: {
							action: 'retry_after_delay',
							parameters: { retry_after_ms: retryAfterMs, limit: 'live_sessions', scope: 'role_credential' },
						},
					},
				);
			}
		}

		const token = newToken();
		const session: StoredSession = {
			id: newId('sess'),
			tokenHash: hashOf(token),
			parentId: roleId,
			name,
			openedBy: opener?.id ?? null,
			rights,
			folder,
			openedAt: now,
			lastUsedAt: now,
			reads: 0,
			writes: 0,
			lastNote: null,
		};
		this.openSessions.set(session.id, session);

		// Not awaited: "last used" is a display hint, and failing to save it must not refuse an agent.
		void this.storage
			.write(this.storage.read().map((each) => (each.id === roleId ? { ...each, last_used_at: now } : each)))
			.catch(() => undefined);

		return { session: this.describe(session, role), token };
	}

	/** Every live session, oldest first. */
	sessions(): readonly LiveSession[] {
		return this.live().map(([session, role]) => this.describe(session, role));
	}

	/** Sessions it opened for other agents end with it. */
	end(sessionId: string): void {
		this.openSessions.delete(sessionId);
	}

	/** Count one served vault read. `path` is null for a search, which opens no single note. */
	recordRead(sessionId: string, path: string | null): void {
		const session = this.openSessions.get(sessionId);
		if (session === undefined) {
			return;
		}
		session.reads += 1;
		session.lastNote = path ?? session.lastNote;
	}

	recordWrite(sessionId: string, path: string): void {
		const session = this.openSessions.get(sessionId);
		if (session !== undefined) {
			session.writes += 1;
			session.lastNote = path;
		}
	}

	private lookUp(hash: string): CredentialIdentity | null {
		const role = this.storage.read().find((each) => sameHash(each.token_hash, hash));
		if (role !== undefined) {
			return this.roleIdentity(role.id);
		}

		const found = this.live().find(([session]) => sameHash(session.tokenHash, hash));
		return found === undefined ? null : this.useSession(...found);
	}

	private roleIdentity(id: string): CredentialIdentity | null {
		const role = this.liveRole(id);
		return role === undefined
			? null
			: {
					credentialId: role.id,
					parentId: null,
					label: role.label,
					tier: 'scoped',
					scopes: role.scopes,
					expiresAt: role.expires_at,
					limit: null,
				};
	}

	private useSession(session: StoredSession, parent: RoleCredential): CredentialIdentity {
		session.lastUsedAt = this.now();
		const opener = this.openSessions.get(session.openedBy ?? '');
		if (opener !== undefined) {
			// An agent that waits for its helpers is not idle.
			opener.lastUsedAt = session.lastUsedAt;
		}
		const { id, parentId, label, scopes, expiresAt, limit } = this.describe(session, parent);
		return { credentialId: id, parentId, label, tier: 'session', scopes, expiresAt, limit };
	}

	/** Worked out at every use, so a session never holds more than its opener does now. */
	private scopesOf(session: StoredSession, role: RoleCredential): readonly Scope[] {
		const opener = this.openSessions.get(session.openedBy ?? '');
		const from = opener === undefined ? role.scopes : this.scopesOf(opener, role).filter((scope) => scope !== 'vault:delete');
		return session.rights === 'read' ? from.filter((scope) => READER_SCOPES.includes(scope)) : from;
	}

	private describe(session: StoredSession, role: RoleCredential): LiveSession {
		const { id, parentId, name, openedBy, folder, openedAt, lastUsedAt, reads, writes, lastNote } = session;
		const scopes = this.scopesOf(session, role);
		return {
			id,
			parentId,
			label: role.label,
			name,
			openedBy,
			scopes,
			limit: folder === null && scopes.length === role.scopes.length ? null : { folder, why: openedBy === null ? 'own' : 'opener' },
			openedAt,
			lastUsedAt,
			expiresAt: Math.min(lastUsedAt + SESSION_IDLE_MS, role.expires_at ?? Number.POSITIVE_INFINITY),
			reads,
			writes,
			lastNote,
		};
	}

	/** Live sessions with the role behind each one. Forgets the ones that ended. */
	private live(): readonly (readonly [StoredSession, RoleCredential])[] {
		const now = this.now();
		const live: (readonly [StoredSession, RoleCredential])[] = [];
		// An opener is always older than what it opened, so it is looked at first.
		for (const session of this.openSessions.values()) {
			const role = this.liveRole(session.parentId);
			const orphaned = session.openedBy !== null && !this.openSessions.has(session.openedBy);
			if (role === undefined || orphaned || now >= session.lastUsedAt + SESSION_IDLE_MS) {
				this.openSessions.delete(session.id);
			} else {
				live.push([session, role]);
			}
		}
		return live;
	}

	private liveRole(id: string): RoleCredential | undefined {
		const role = this.storage.read().find((each) => each.id === id);
		return role === undefined || (role.expires_at !== null && this.now() >= role.expires_at)
			? undefined
			: role;
	}
}
