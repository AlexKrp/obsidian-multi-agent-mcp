/** The request log's files: bounded, private, and never in the way of a request. */

import { chmodSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';

import { describe, expect, it, vi } from 'vitest';

import { createApiLog } from '../../src/integrations/api-log.js';
import { REQUEST_LOG_LIMITS, RequestLog, type LogLine, type RequestLogLimits } from '../../src/integrations/request-log.js';
import { openChanges, temporaryFolder } from '../support/changes-harness.js';

const DAY = 24 * 60 * 60 * 1000;

function open(limits: Partial<RequestLogLimits> = {}, folder = `${temporaryFolder()}/logs`) {
	const clock = { now: Date.now() };
	const state = { isOn: true };
	const onProblem = vi.fn();
	const log = new RequestLog({
		folder,
		isOn: () => state.isOn,
		now: () => clock.now,
		onProblem,
		limits: { ...REQUEST_LOG_LIMITS, ...limits },
	});
	const add = (operation: string) => log.write({ level: 'info', event: 'request', operation });
	const lines = () =>
		readdirSync(folder)
			.sort()
			.flatMap((name) => readFileSync(`${folder}/${name}`, 'utf8').trimEnd().split('\n'))
			.map((line) => JSON.parse(line) as Record<string, unknown>);
	return { log, folder, clock, state, onProblem, add, lines };
}

describe('the request log', () => {
	it('keeps one line for each write, in order, and only the user can read it', async () => {
		const { log, folder, add, lines } = open();
		add('one');
		add('two\n{"forged":true}');
		expect(existsSync(folder)).toBe(false);
		await log.flush();
		expect(lines().map(({ operation }) => operation)).toEqual(['one', 'two\n{"forged":true}']);
		expect(lines()[0]).toMatchObject({ v: 1, level: 'info' });
		expect(lines()[0]?.['at']).toMatch(/^\d{4}-.*Z$/);
		if (process.platform !== 'win32') {
			expect(statSync(folder).mode & 0o777).toBe(0o700);
			expect(statSync(`${folder}/api-000001.jsonl`).mode & 0o777).toBe(0o600);
		}
	});

	it('writes an error at once, and nothing while it is off', async () => {
		const { log, state, add, lines } = open();
		log.write({ level: 'error', event: 'error' });
		await vi.waitFor(() => expect(lines()).toHaveLength(1));
		state.isOn = false;
		add('unseen');
		await log.flush();
		expect(lines()).toHaveLength(1);
	});

	it('goes on in the same file after a reload, and in a new one when that is full or a day old', async () => {
		const first = open({ fileBytes: 150 });
		first.add('one');
		await first.log.flush();
		const second = open({ fileBytes: 150 }, first.folder);
		second.add('two');
		await second.log.flush();
		expect(readdirSync(first.folder)).toHaveLength(1);
		second.add('three');
		await second.log.flush();
		expect(readdirSync(first.folder)).toHaveLength(2);
		second.clock.now += DAY;
		second.add('four');
		await second.log.flush();
		expect(readdirSync(first.folder)).toHaveLength(3);
		expect(second.lines().map(({ operation }) => operation)).toEqual(['one', 'two', 'three', 'four']);
	});

	it('removes whole files, oldest first, by size and by age, also while it is off', async () => {
		const { log, folder, clock, state, add } = open({ fileBytes: 1, maxBytes: 200 });
		for (const name of ['one', 'two', 'three', 'four']) {
			add(name);
			await log.flush();
		}
		expect(readdirSync(folder)).toEqual(['api-000003.jsonl', 'api-000004.jsonl']);
		writeFileSync(`${folder}/mine.txt`, 'not a log');
		state.isOn = false;
		clock.now += 14 * DAY;
		await log.flush();
		expect(readdirSync(folder)).toEqual(['mine.txt']);
	});

	it('drops lines past the limit and says how many', async () => {
		const { log, add, lines } = open({ waitingLines: 4 });
		for (let index = 0; index < 7; index += 1) {
			add(String(index));
		}
		await log.flush();
		add('later');
		await log.flush();
		const kept = lines().filter(({ event }) => event === 'request').length;
		const dropped = lines().find(({ event }) => event === 'dropped');
		expect(dropped?.['lines']).toBeGreaterThan(0);
		expect(kept + Number(dropped?.['lines'])).toBe(8);
	});

	it.skipIf(process.platform === 'win32')('reports a folder it cannot write once, counts what was lost, and recovers', async () => {
		const { log, folder, onProblem, add, lines } = open();
		await log.flush();
		chmodSync(folder, 0o500);
		add('lost');
		await log.flush();
		expect(log.problem()).not.toBeNull();
		// Opening the folder again gives the user the right to write in it back.
		add('kept');
		await log.flush();
		expect(log.problem()).toBeNull();
		expect(onProblem).toHaveBeenCalledOnce();
		expect(lines()).toMatchObject([{ operation: 'kept' }, { event: 'dropped', lines: 1 }]);
	});

	it('clears its own files, and clearing the change history leaves them alone', async () => {
		const { root, service } = await openChanges();
		const { log, folder, add } = open({}, `${root}/logs`);
		add('one');
		await log.flush();
		await service.clearHistory();
		expect(readdirSync(folder)).toEqual(['api-000001.jsonl']);
		writeFileSync(`${folder}/mine.txt`, 'not a log');
		await log.clear();
		expect(readdirSync(folder)).toEqual(['mine.txt']);
	});
});

describe('an error in the log', () => {
	it('has its type, code, cause, and stack, but no message and no folder', () => {
		const shown = vi.spyOn(console, 'error').mockImplementation(() => {});
		const keep = vi.fn<(line: LogLine) => void>();
		const cause = Object.assign(new TypeError('SECRET\n    at SECRET (/a/b.js:1:2)'), { code: 'EACCES' });
		cause.stack += '\n    at read (/Users/somebody/My Vault/main.js:7:9)';
		createApiLog(() => false, keep).error('it broke', { request_id: 'req_1', path: 'SECRET' }, new Error('SECRET', { cause }));
		shown.mockRestore();

		const [line] = keep.mock.calls[0] ?? [];
		expect(line).toMatchObject({ event: 'error', request_id: 'req_1', what: 'it broke', error: 'Error', cause: { error: 'TypeError', error_code: 'EACCES' } });
		expect((line as unknown as { cause: { stack: string[] } }).cause.stack.at(-1)).toBe('at read (main.js:7:9)');
		expect(JSON.stringify(line)).not.toMatch(/SECRET|somebody|My Vault/);
	});
});
