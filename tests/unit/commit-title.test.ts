import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

const REPO = resolve(import.meta.dirname, '..', '..');
const scratch = mkdtempSync(join(tmpdir(), 'commit-title-'));
afterAll(() => {
	rmSync(scratch, { recursive: true, force: true });
});

const ran = join(scratch, 'ran');

/** Through the contract itself, because its quoting is what keeps a title from being run. */
const accepted = (title: string): boolean =>
	spawnSync('task', ['commit:title'], { cwd: REPO, env: { ...process.env, PR_TITLE: title, RAN: ran, CONTRACT_LOG_DIR: scratch } }).status === 0;

describe('the title of a pull request', () => {
	it('needs a scope, and has to be there', () => {
		expect(accepted('feat(changes): keep the blank line (#15)')).toBe(true);
		expect(accepted('feat: keep the blank line (#15)')).toBe(false);
		expect(accepted('')).toBe(false);
	}, 60_000);

	it('is only text, whatever it holds', () => {
		expect(accepted(`fix(ci): it's "a" $(touch "$RAN") (#1)`)).toBe(true);
		expect(accepted(`fix(ci): \`touch $RAN\` '; touch $RAN; ' "; touch $RAN; " (#1)`)).toBe(true);
		expect(existsSync(ran)).toBe(false);
	}, 60_000);
});
