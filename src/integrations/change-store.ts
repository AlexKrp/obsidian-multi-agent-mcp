/**
 * The change history on disk, outside the vault.
 *
 *   <root>/vault.json               the vault path, the format version, and the reserved sequence numbers
 *   <root>/journal-000001.jsonl     one JSON entry per line, only ever added to
 *   <root>/content/<sha256>         the text of a note before a change
 *
 * The format is frozen at version 1: undo depends on entries written by earlier versions of this plugin.
 */

import { createHash } from 'node:crypto';
import { closeSync, fsyncSync, openSync, renameSync, writeSync } from 'node:fs';
import { chmod, mkdir, open, readdir, readFile, rename, rm, stat, truncate } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import {
	CHANGE_OUTCOMES,
	journalEntryOf,
	settle,
	type ChangeHistory,
	type ChangeIntent,
	type ChangeOutcome,
	type ChangeRecord,
} from '../core/changes/history.js';
import { journalUnavailable } from '../core/changes/service.js';
import type { ChangeJournal, JournalEntry } from '../core/journal.js';
import { NO_LOG, type ApiLog } from '../core/log.js';
import { REVISION_PREFIX, revisionOf } from '../core/vault/revision.js';

const FORMAT_VERSION = 1;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface RetentionLimits {
	readonly maxAgeMs: number;
	readonly maxBytes: number;
	/** A file is closed at this age or size, because only whole files are ever removed. */
	readonly fileAgeMs: number;
	readonly fileBytes: number;
	readonly fileTextBytes: number;
}

export const RETENTION: RetentionLimits = Object.freeze({
	maxAgeMs: 90 * DAY_MS,
	maxBytes: 500_000_000,
	fileAgeMs: 7 * DAY_MS,
	fileBytes: 5_000_000,
	fileTextBytes: 50_000_000,
});

/** Where this vault's history is kept: the user's application data folder, one folder for each vault path. */
export function historyFolder(vaultPath: string, platform = process.platform, env = process.env): string {
	const data =
		platform === 'darwin'
			? join(homedir(), 'Library', 'Application Support')
			: platform === 'win32'
				? (env['APPDATA'] ?? join(homedir(), 'AppData', 'Roaming'))
				: (env['XDG_DATA_HOME'] ?? join(homedir(), '.local', 'share'));
	const name = createHash('sha256').update(vaultPath, 'utf8').digest('hex').slice(0, 32);
	return join(data, 'agentic-obsidian-api', name);
}

interface JournalFile {
	readonly number: number;
	bytes: number;
	textBytes: number;
	firstAt: number | null;
}

interface Stored {
	readonly file: number;
	readonly intent: ChangeIntent;
	record: ChangeRecord | null;
}

export interface ChangeStoreOptions {
	readonly root: string;
	readonly vaultPath: string;
	readonly journal: ChangeJournal;
	readonly now: () => number;
	/** The revision of a note as it is on disk now, or null when there is none. */
	readonly revisionAt: (path: string) => Promise<string | null>;
	readonly limits?: RetentionLimits;
	readonly log?: ApiLog;
}

/** Open the history and settle what a crash left open. Never throws: a store that cannot open says why. */
export async function openChangeStore(options: ChangeStoreOptions): Promise<ChangeHistory> {
	const store = new ChangeStore(options);
	await store.open();
	return store;
}

const UNREADABLE = 'The change history on this computer cannot be read. Clear it to let agents change notes again.';
const NEWER = 'The change history was written by a newer version of this plugin. Update the plugin, or clear the history.';
const NOT_WRITABLE = 'The change history folder cannot be written. Check the free disk space and the folder permissions, then restart Obsidian.';

class UnreadableHistory extends Error {}

class ChangeStore implements ChangeHistory {
	private reason: string | null = null;
	private files: JournalFile[] = [];
	/** shortcut: every kept change is in memory, about 1 KB each. Read from disk when histories pass 100,000 changes. */
	private stored: Stored[] = [];
	/** Revision hash to size, for every old text on disk. */
	private readonly texts = new Map<string, number>();
	private readonly limits: RetentionLimits;
	private readonly log: ApiLog;

	constructor(private readonly options: ChangeStoreOptions) {
		this.limits = options.limits ?? RETENTION;
		this.log = options.log ?? NO_LOG;
	}

	problem(): string | null {
		return this.reason;
	}

	changes(): readonly ChangeRecord[] {
		return this.stored.flatMap(({ record }) => (record === null ? [] : [record]));
	}

	async open(): Promise<void> {
		let reserved = 0;
		try {
			await this.makeFolders();
			reserved = await this.readReserved();
			await this.readFiles();
		} catch (error: unknown) {
			this.reason = error instanceof UnreadableHistory ? error.message : NOT_WRITABLE;
			this.log.error('the change history could not be opened', {}, error);
		}
		const used = this.stored.reduce((most, { record }) => Math.max(most, record?.sequence ?? 0), 0);
		this.options.journal.attach({
			usedThrough: Math.max(reserved, used),
			entries: (): readonly JournalEntry[] => this.changes().map(journalEntryOf),
			reserve: (through) => {
				// A history that cannot be read is left exactly as it is, until the user clears it.
				if (this.reason === null) {
					this.writeVaultFile(through);
				}
			},
		});
		if (this.reason !== null) {
			return;
		}
		try {
			for (const { intent, record } of [...this.stored]) {
				if (record === null) {
					await this.finish(intent.change, await settle(intent, this.options.revisionAt));
				}
			}
			await this.prune();
		} catch (error: unknown) {
			this.reason = NOT_WRITABLE;
			this.log.error('the change history could not be brought up to date', {}, error);
		}
	}

	async begin(intent: ChangeIntent, oldText: string | null): Promise<void> {
		if (this.reason !== null) {
			throw journalUnavailable();
		}
		try {
			await this.prune();
			const file = this.files.at(-1) ?? this.addFile();
			if (oldText !== null) {
				file.textBytes += await this.saveText(oldText);
			}
			const at = this.options.now();
			const sequence = this.options.journal.takeSequence();
			await this.append(file, intentLine(intent, sequence, at), true);
			file.firstAt ??= at;
			this.stored.push({ file: file.number, intent, record: null });
		} catch (error: unknown) {
			this.log.error('a change could not be recorded, so it was not made', { request_id: intent.requestId }, error);
			throw journalUnavailable(`${NOT_WRITABLE} Nothing was changed.`);
		}
	}

	async finish(change: string, outcome: ChangeOutcome): Promise<ChangeRecord> {
		const entry = this.stored.find(({ intent, record }) => intent.change === change && record === null);
		const file = this.files.find(({ number }) => number === entry?.file);
		if (entry === undefined || file === undefined) {
			throw new Error('a result was reported for a change that was never begun');
		}
		const record: ChangeRecord = Object.freeze({
			...entry.intent,
			sequence: this.options.journal.takeSequence(),
			at: this.options.now(),
			outcome,
		});
		entry.record = record;
		// Not forced to disk, and allowed to fail: the note is already changed, and the next start settles it.
		await this.append(
			file,
			{ v: FORMAT_VERSION, seq: record.sequence, at: record.at, kind: 'result', change, outcome },
			false,
		).catch((error: unknown) => {
			this.log.error('the result of a change could not be recorded', { request_id: record.requestId, change }, error);
		});
		return record;
	}

	async text(revision: string): Promise<string | null> {
		const text = await readFile(this.textPath(revision), 'utf8').catch(() => null);
		return text !== null && revisionOf(text) === revision ? text : null;
	}

	/** Close the newest file when it is old or full, then remove whole files past the limits, oldest first. */
	async prune(): Promise<void> {
		if (this.reason !== null) {
			return;
		}
		const now = this.options.now();
		const { maxAgeMs, maxBytes, fileAgeMs, fileBytes, fileTextBytes } = this.limits;
		const newest = this.files.at(-1);
		if (
			newest !== undefined &&
			newest.firstAt !== null &&
			(now - newest.firstAt >= fileAgeMs || newest.bytes >= fileBytes || newest.textBytes >= fileTextBytes)
		) {
			// The last result in it was not forced to disk, and nothing later in this file will do it.
			await syncToDisk(this.filePath(newest.number));
			this.addFile();
		}
		for (;;) {
			const [oldest] = this.files;
			const total = [...this.files.map(({ bytes }) => bytes), ...this.texts.values()].reduce((sum, each) => sum + each, 0);
			if (
				oldest === undefined ||
				this.files.length === 1 ||
				(total <= maxBytes && (oldest.firstAt === null || now - oldest.firstAt < maxAgeMs))
			) {
				break;
			}
			await rm(this.filePath(oldest.number), { force: true });
			this.files.shift();
			this.stored = this.stored.filter(({ file }) => file !== oldest.number);
			await this.removeUnusedTexts();
		}
	}

	async clear(): Promise<void> {
		await this.makeFolders();
		for (const number of await this.fileNumbers()) {
			await rm(this.filePath(number), { force: true });
		}
		this.files = [];
		this.stored = [];
		await this.removeUnusedTexts();
		// Keeps the reservation, so a cleared history does not hand out old sequence numbers again.
		this.writeVaultFile(this.options.journal.reservedThrough());
		this.reason = null;
	}

	private async makeFolders(): Promise<void> {
		await mkdir(join(this.options.root, 'content'), { recursive: true, mode: 0o700 });
		await chmod(this.options.root, 0o700);
	}

	private async readReserved(): Promise<number> {
		const source = await readFile(join(this.options.root, 'vault.json'), 'utf8').catch((error: unknown) => {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
				return null;
			}
			throw error;
		});
		if (source === null) {
			return 0;
		}
		const stored = parsed(source);
		requireVersion(stored);
		if (!isCount(stored?.['reserved'])) {
			throw new UnreadableHistory(UNREADABLE);
		}
		return stored['reserved'];
	}

	/** Synchronous, because the journal hands out numbers synchronously. It runs once in a thousand entries. */
	private writeVaultFile(reserved: number): void {
		const path = join(this.options.root, 'vault.json');
		const handle = openSync(`${path}.tmp`, 'w', 0o600);
		try {
			writeSync(handle, JSON.stringify({ v: FORMAT_VERSION, vault: this.options.vaultPath, reserved }));
			fsyncSync(handle);
		} finally {
			closeSync(handle);
		}
		renameSync(`${path}.tmp`, path);
	}

	private async readFiles(): Promise<void> {
		for (const name of await readdir(join(this.options.root, 'content'))) {
			this.texts.set(name, (await stat(join(this.options.root, 'content', name))).size);
		}
		for (const number of await this.fileNumbers()) {
			await this.readJournalFile(number);
		}
		await this.removeUnusedTexts();
	}

	private async readJournalFile(number: number): Promise<void> {
		const path = this.filePath(number);
		const source = await readFile(path, 'utf8');
		const lines = source.split('\n');
		const file: JournalFile = { number, bytes: 0, textBytes: 0, firstAt: null };
		this.files.push(file);
		for (const [index, line] of lines.entries()) {
			if (line === '' && index === lines.length - 1) {
				break;
			}
			const entry = parsed(line);
			// Only the last line can be cut short by a crash. It is dropped, and cut off so nothing is added to it.
			const isLast = index === lines.length - 1 || (index === lines.length - 2 && lines[index + 1] === '');
			if (index === lines.length - 1 || (entry === null && isLast)) {
				await truncate(path, file.bytes);
				break;
			}
			requireVersion(entry);
			if (entry === null || !this.take(entry, file)) {
				throw new UnreadableHistory(UNREADABLE);
			}
			file.bytes += Buffer.byteLength(line, 'utf8') + 1;
		}
	}

	/** Apply one line. False when it is not a line this version writes. */
	private take(entry: Json, file: JournalFile): boolean {
		const { seq, at, kind, change } = entry;
		if (!isCount(seq) || !isCount(at) || typeof change !== 'string') {
			return false;
		}
		if (kind === 'intent') {
			const intent = intentOf(entry, change);
			if (intent === null) {
				return false;
			}
			file.firstAt ??= at;
			file.textBytes += this.texts.get(hashOf(intent.before)) ?? 0;
			this.stored.push({ file: file.number, intent, record: null });
			return true;
		}
		const outcome = CHANGE_OUTCOMES.find((each) => each === entry['outcome']);
		const begun = [...this.stored].reverse().find(({ intent }) => intent.change === change);
		if (kind !== 'result' || outcome === undefined || begun === undefined) {
			return false;
		}
		begun.record = Object.freeze({ ...begun.intent, sequence: seq, at, outcome });
		return true;
	}

	private addFile(): JournalFile {
		const file = { number: (this.files.at(-1)?.number ?? 0) + 1, bytes: 0, textBytes: 0, firstAt: null };
		this.files.push(file);
		return file;
	}

	private async append(file: JournalFile, line: Json, force: boolean): Promise<void> {
		const path = this.filePath(file.number);
		const bytes = Buffer.from(`${JSON.stringify(line)}\n`, 'utf8');
		try {
			const handle = await open(path, 'a', 0o600);
			try {
				await handle.appendFile(bytes);
				if (force) {
					await handle.sync();
				}
			} finally {
				await handle.close();
			}
			if (file.bytes === 0) {
				await syncFolder(this.options.root);
			}
			file.bytes += bytes.byteLength;
		} catch (error: unknown) {
			// Half a line would turn into a broken line in the middle once another one is added.
			await truncate(path, file.bytes).catch((failure: unknown) => {
				if ((failure as NodeJS.ErrnoException).code !== 'ENOENT') {
					this.reason = NOT_WRITABLE;
				}
			});
			throw error;
		}
	}

	/** Store a text once, under its hash. Returns the bytes this added. */
	private async saveText(text: string): Promise<number> {
		const revision = revisionOf(text);
		const hash = hashOf(revision);
		if (this.texts.has(hash)) {
			return 0;
		}
		const path = this.textPath(revision);
		const handle = await open(`${path}.tmp`, 'w', 0o600);
		try {
			await handle.writeFile(text, 'utf8');
			await handle.sync();
		} finally {
			await handle.close();
		}
		await rename(`${path}.tmp`, path);
		await syncFolder(join(this.options.root, 'content'));
		const size = Buffer.byteLength(text, 'utf8');
		this.texts.set(hash, size);
		return size;
	}

	private async removeUnusedTexts(): Promise<void> {
		const used = new Set(this.stored.map(({ intent }) => hashOf(intent.before)));
		for (const name of await readdir(join(this.options.root, 'content'))) {
			// Matched by name, so a file somebody else put here is left alone.
			if (/^[0-9a-f]{64}(?:\.tmp)?$/.test(name) && !used.has(name)) {
				await rm(join(this.options.root, 'content', name), { force: true });
				this.texts.delete(name);
			}
		}
	}

	private async fileNumbers(): Promise<readonly number[]> {
		return (await readdir(this.options.root))
			.flatMap((name) => /^journal-(\d{6,})\.jsonl$/.exec(name)?.[1] ?? [])
			.map(Number)
			.sort((left, right) => left - right);
	}

	private filePath(number: number): string {
		return join(this.options.root, `journal-${String(number).padStart(6, '0')}.jsonl`);
	}

	private textPath(revision: string): string {
		return join(this.options.root, 'content', hashOf(revision));
	}
}

/** Force a new file's name to disk, not only its bytes. Windows cannot open a folder, and does not need this. */
async function syncFolder(path: string): Promise<void> {
	if (process.platform !== 'win32') {
		await syncToDisk(path, 'r');
	}
}

async function syncToDisk(path: string, flags = 'r+'): Promise<void> {
	const handle = await open(path, flags);
	try {
		await handle.sync();
	} finally {
		await handle.close();
	}
}

type Json = Readonly<Record<string, unknown>>;

function hashOf(revision: string | null): string {
	return revision?.slice(REVISION_PREFIX.length) ?? '';
}

function parsed(source: string): Json | null {
	try {
		const value: unknown = JSON.parse(source);
		return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : null;
	} catch {
		return null;
	}
}

function requireVersion(entry: Json | null): void {
	const version = entry?.['v'];
	if (version !== FORMAT_VERSION) {
		throw new UnreadableHistory(typeof version === 'number' && version > FORMAT_VERSION ? NEWER : UNREADABLE);
	}
}

function isCount(value: unknown): value is number {
	return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function intentLine(intent: ChangeIntent, seq: number, at: number): Json {
	const { change, operation, path, to, before, after, actor, key, requestId, undoes } = intent;
	return {
		v: FORMAT_VERSION,
		seq,
		at,
		kind: 'intent',
		change,
		operation,
		path,
		to,
		before,
		after,
		actor: {
			actor_id: actor.actorId,
			parent_id: actor.parentId,
			tier: actor.tier,
			client_id: actor.clientId,
			session_id: actor.sessionId,
		},
		key,
		request_id: requestId,
		undoes,
	};
}

function intentOf(line: Json, change: string): ChangeIntent | null {
	const { operation, path, to, before, after, key, request_id: requestId, undoes } = line;
	const actor = line['actor'] as Json | null | undefined;
	const text = (value: unknown): value is string => typeof value === 'string';
	const textOrNull = (value: unknown): value is string | null => value === null || typeof value === 'string';
	if (
		!text(operation) || !text(path) || !text(key) || !text(requestId) ||
		!textOrNull(to) || !textOrNull(before) || !textOrNull(after) || !textOrNull(undoes) ||
		typeof actor !== 'object' || actor === null || !text(actor['actor_id']) || !textOrNull(actor['parent_id'])
	) {
		return null;
	}
	return {
		change,
		operation: operation as ChangeIntent['operation'],
		path,
		to,
		before,
		after,
		actor: {
			actorId: actor['actor_id'],
			parentId: actor['parent_id'],
			tier: actor['tier'] as ChangeIntent['actor']['tier'],
			clientId: textOrNull(actor['client_id']) ? actor['client_id'] : null,
			sessionId: textOrNull(actor['session_id']) ? actor['session_id'] : null,
		},
		key,
		requestId,
		undoes,
	};
}
