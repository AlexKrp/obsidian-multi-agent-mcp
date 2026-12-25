/**
 * The request log on disk, in `logs/` beside the change history and outside the vault.
 *
 *   logs/api-000001.jsonl     one JSON line per finished request, error, or server event
 *
 * Lines wait in memory, so no request waits for the disk. When they cannot be written the API carries
 * on, and `problem()` says so. The format is for the user and is not part of the API contract.
 */

import { appendFile, chmod, mkdir, readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';

const FORMAT_VERSION = 1;
const DAY_MS = 24 * 60 * 60 * 1000;

export type LogLine = Readonly<Record<string, unknown>> & {
	readonly level: 'info' | 'error';
	readonly event: 'request' | 'error' | 'server' | 'dropped';
};

export interface RequestLogLimits {
	/** Whole files are removed this long after their last line. */
	readonly maxAgeMs: number;
	readonly maxBytes: number;
	/** A new file is started at this age or size, because only whole files are ever removed. */
	readonly fileAgeMs: number;
	readonly fileBytes: number;
	readonly waitingLines: number;
}

export const REQUEST_LOG_LIMITS: RequestLogLimits = Object.freeze({
	maxAgeMs: 14 * DAY_MS,
	maxBytes: 50_000_000,
	fileAgeMs: DAY_MS,
	fileBytes: 5_000_000,
	waitingLines: 1000,
});

interface LogFile {
	readonly number: number;
	readonly startedAt: number;
	bytes: number;
	lastAt: number;
}

export interface RequestLogOptions {
	readonly folder: string;
	readonly isOn: () => boolean;
	readonly now: () => number;
	/** Told once each time writing starts to fail, not for every line. */
	readonly onProblem: (error: unknown) => void;
	readonly limits?: RequestLogLimits;
}

export class RequestLog {
	private waiting: string[] = [];
	private dropped = 0;
	private failed = false;
	/** Null until the folder has been read. */
	private files: LogFile[] | null = null;
	/** The last piece of disk work, so that two never run at once. */
	private work: Promise<void> = Promise.resolve();
	private readonly limits: RequestLogLimits;

	constructor(private readonly options: RequestLogOptions) {
		this.limits = options.limits ?? REQUEST_LOG_LIMITS;
	}

	get folder(): string {
		return this.options.folder;
	}

	problem(): string | null {
		return this.failed ? 'The request log cannot be written. Check the free disk space and the folder permissions.' : null;
	}

	write(line: LogLine): void {
		if (!this.options.isOn()) {
			return;
		}
		if (this.waiting.length >= this.limits.waitingLines) {
			this.dropped += 1;
			return;
		}
		this.waiting.push(this.stamped(line));
		// Not only on the timer: a minimized window can slow that to once a minute.
		if (line.level === 'error' || this.waiting.length === Math.ceil(this.limits.waitingLines / 2)) {
			void this.flush();
		}
	}

	/** Write what is waiting, and remove files past the limits. Never rejects. */
	flush(): Promise<void> {
		return this.next(async () => {
			const lines = this.waiting;
			const dropped = this.dropped;
			this.waiting = [];
			this.dropped = 0;
			if (dropped > 0) {
				lines.push(this.stamped({ level: 'error', event: 'dropped', lines: dropped }));
			}
			try {
				const files = await this.open();
				if (lines.length > 0) {
					await this.append(files, `${lines.join('\n')}\n`);
				}
				await this.prune(files);
				this.failed = false;
			} catch (error: unknown) {
				this.dropped += dropped === 0 ? lines.length : lines.length - 1 + dropped;
				this.files = null;
				if (!this.failed) {
					this.failed = true;
					this.options.onProblem(error);
				}
			}
		});
	}

	/** Remove every log file, and nothing else in the folder. */
	async clear(): Promise<void> {
		await this.next(async () => {
			this.waiting = [];
			this.dropped = 0;
			const files = await this.open();
			this.files = null;
			for (const { number } of files) {
				await rm(this.pathOf(number), { force: true });
			}
		});
	}

	private next(task: () => Promise<void>): Promise<void> {
		const done = this.work.then(task);
		this.work = done.catch(() => undefined);
		return done;
	}

	private stamped(line: LogLine): string {
		return JSON.stringify({ v: FORMAT_VERSION, at: new Date(this.options.now()).toISOString(), ...line });
	}

	private async open(): Promise<LogFile[]> {
		if (this.files !== null) {
			return this.files;
		}
		await mkdir(this.options.folder, { recursive: true, mode: 0o700 });
		await chmod(this.options.folder, 0o700);
		const files: LogFile[] = [];
		for (const name of await readdir(this.options.folder)) {
			const number = /^api-(\d{6,})\.jsonl$/.exec(name)?.[1];
			if (number !== undefined) {
				const { size, birthtimeMs, mtimeMs } = await stat(join(this.options.folder, name));
				files.push({ number: Number(number), startedAt: birthtimeMs, bytes: size, lastAt: mtimeMs });
			}
		}
		this.files = files.sort((left, right) => left.number - right.number);
		return this.files;
	}

	private async append(files: LogFile[], text: string): Promise<void> {
		const now = this.options.now();
		let file = files.at(-1);
		if (file === undefined || file.bytes >= this.limits.fileBytes || now - file.startedAt >= this.limits.fileAgeMs) {
			file = { number: (file?.number ?? 0) + 1, startedAt: now, bytes: 0, lastAt: now };
			files.push(file);
		}
		await appendFile(this.pathOf(file.number), text, { mode: 0o600 });
		file.bytes += Buffer.byteLength(text, 'utf8');
		file.lastAt = now;
	}

	private async prune(files: LogFile[]): Promise<void> {
		for (;;) {
			const [oldest] = files;
			const total = files.reduce((sum, { bytes }) => sum + bytes, 0);
			const isOld = oldest !== undefined && this.options.now() - oldest.lastAt >= this.limits.maxAgeMs;
			if (oldest === undefined || !(isOld || (files.length > 1 && total > this.limits.maxBytes))) {
				return;
			}
			await rm(this.pathOf(oldest.number), { force: true });
			files.shift();
		}
	}

	private pathOf(number: number): string {
		return join(this.options.folder, `api-${String(number).padStart(6, '0')}.jsonl`);
	}
}
