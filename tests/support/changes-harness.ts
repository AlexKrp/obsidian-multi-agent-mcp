/** The change service over a mock vault and a real history folder, so a "restart" reads real files. */

import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { App } from 'obsidian';
import { afterEach } from 'vitest';

import type { ChangeHistory } from '../../src/core/changes/history.js';
import { ChangeService, type ChangeCaller } from '../../src/core/changes/service.js';
import type { Scope } from '../../src/core/auth/scopes.js';
import { ROLE_SCOPES } from '../../src/core/auth/credentials.js';
import { NO_DEPENDENCIES } from '../../src/core/dependencies.js';
import { ChangeJournal } from '../../src/core/journal.js';
import type { ApiLog } from '../../src/core/log.js';
import type { TemplatePort, VaultWriter } from '../../src/core/vault/ports.js';
import { openChangeStore, type RetentionLimits } from '../../src/integrations/change-store.js';
import { createObsidianVaultWriter } from '../../src/integrations/obsidian-writer.js';
import type { FeatureId } from '../../src/toggles.js';
import { portsOver } from '../contract/fixtures.js';
import { createMockApp, type MockApp, type MockFileFixture } from '../mocks/obsidian.js';

const folders: string[] = [];

export function temporaryFolder(): string {
	const folder = mkdtempSync(join(tmpdir(), 'agentic-changes-'));
	folders.push(folder);
	return folder;
}

export function copyOf(folder: string): string {
	const copy = temporaryFolder();
	cpSync(folder, copy, { recursive: true });
	return copy;
}

afterEach(() => {
	for (const folder of folders.splice(0)) {
		rmSync(folder, { recursive: true, force: true });
	}
});

let ids = 0;

export interface Changes {
	readonly mock: MockApp;
	readonly root: string;
	readonly clock: { now: number };
	readonly journal: ChangeJournal;
	readonly history: ChangeHistory;
	readonly service: ChangeService;
	readonly writer: VaultWriter;
	/** The note as it is on disk, or null. */
	text(path: string): string | null;
}

export async function openChanges(options: {
	readonly mock?: MockApp;
	readonly files?: readonly MockFileFixture[];
	readonly root?: string;
	readonly clock?: { now: number };
	readonly limits?: RetentionLimits;
	readonly templates?: TemplatePort;
	readonly wrapWriter?: (writer: VaultWriter) => VaultWriter;
	readonly log?: ApiLog;
} = {}): Promise<Changes> {
	const mock = options.mock ?? createMockApp({ files: options.files ?? [] });
	const root = options.root ?? temporaryFolder();
	const clock = options.clock ?? { now: 1_700_000_000_000 };
	const journal = new ChangeJournal();
	const plain = createObsidianVaultWriter(mock as unknown as App);
	const writer = options.wrapWriter?.(plain) ?? plain;
	const now = (): number => clock.now;
	const history = await openChangeStore({
		root,
		vaultPath: '/mock/vault',
		journal,
		now,
		revisionAt: (path) => plain.revisionAt(path),
		...(options.limits === undefined ? {} : { limits: options.limits }),
		...(options.log === undefined ? {} : { log: options.log }),
	});
	const ports = portsOver(mock);
	const service = new ChangeService({
		files: ports.files,
		writer,
		...(options.templates === undefined ? {} : { templates: options.templates }),
		history,
		now,
		newId: () => `chg_${String((ids += 1))}`,
		linkedFrom: async (path) =>
			Object.values((await ports.structure.linkSnapshot()).resolved).filter((row) => (row[path] ?? 0) > 0).length,
	});
	return {
		mock,
		root,
		clock,
		journal,
		history,
		service,
		writer,
		text: (path) => {
			const file = mock.vault.getFileByPath(path);
			let text: string | null = null;
			if (file !== null) {
				// The mock runs this at once, and it is the one view that shows a byte order mark.
				void mock.vault.process(file, (data) => (text = data));
			}
			return text;
		},
	};
}

export function caller(
	options: { readonly role?: string; readonly session?: string; readonly features?: readonly FeatureId[]; readonly scopes?: readonly Scope[]; readonly folder?: string } = {},
): ChangeCaller {
	return {
		actor: {
			actorId: options.session ?? 'sess_1',
			parentId: options.role ?? 'cred_1',
			tier: 'session',
			clientId: null,
			sessionId: null,
		},
		scopes: options.scopes ?? ROLE_SCOPES.writer,
		limit: options.folder === undefined ? null : { folder: options.folder, why: 'opener' },
		gate: { enabled: options.features ?? ['changes', 'delete'], dependencies: NO_DEPENDENCIES },
		requestId: 'req_1',
		deadlineAtMs: Number.POSITIVE_INFINITY,
	};
}
