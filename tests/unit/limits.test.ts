import { describe, expect, it } from 'vitest';

import {
	CONCURRENT_SCANS_GLOBAL,
	CONCURRENT_SCANS_PER_CREDENTIAL,
	FILE_READS_GLOBAL_BURST,
	FILE_READS_GLOBAL_REFILL_PER_SECOND,
	FILE_READS_PER_CREDENTIAL_BURST,
	FILE_READS_PER_CREDENTIAL_REFILL_PER_SECOND,
	IN_FLIGHT_WAIT_MS,
	LIMITS,
	MAX_BYTES_PER_RESPONSE,
	MAX_FILES_PER_REQUEST,
	REQUEST_DEADLINE_MS_CEILING,
	REQUEST_DEADLINE_MS_DEFAULT,
} from '../../src/core/limits.js';

/**
 * One assertion per published number, from docs/internal/api-contract.md and
 * docs/internal/concurrency.md. A changed limit must fail here, so the change is a
 * deliberate edit to a test that names what moved rather than a quiet drift.
 */
describe('published limits', () => {
	it('caps the files one request may read at 2000', () => {
		expect(LIMITS.max_files_per_request).toBe(2000);
	});

	it('caps one response at 50000 bytes', () => {
		expect(LIMITS.max_bytes_per_response).toBe(50000);
	});

	it('allows a per-credential burst of 2000 file reads', () => {
		expect(LIMITS.file_reads.per_credential.burst).toBe(2000);
	});

	it('refills the per-credential bucket at 500 reads per second', () => {
		expect(LIMITS.file_reads.per_credential.refill_per_second).toBe(500);
	});

	it('allows a global burst of 10000 file reads', () => {
		expect(LIMITS.file_reads.global.burst).toBe(10000);
	});

	it('refills the global bucket at 2000 reads per second', () => {
		expect(LIMITS.file_reads.global.refill_per_second).toBe(2000);
	});

	it('caps one credential at 1 concurrent scan', () => {
		expect(LIMITS.concurrent_scans.per_credential).toBe(1);
	});

	it('caps the whole plugin at 3 concurrent scans', () => {
		expect(LIMITS.concurrent_scans.global).toBe(3);
	});

	it('defaults the request deadline to 5000 ms', () => {
		expect(LIMITS.request_deadline_ms.default).toBe(5000);
	});

	it('ceils the request deadline at 30000 ms', () => {
		expect(LIMITS.request_deadline_ms.ceiling).toBe(30000);
	});

	it('waits 2000 ms for an in-flight slot before failing', () => {
		expect(LIMITS.in_flight_wait_ms).toBe(2000);
	});
});

describe('limits are frozen', () => {
	it('cannot be mutated by a caller that misreads them as configuration', () => {
		expect(Object.isFrozen(LIMITS)).toBe(true);
		expect(Object.isFrozen(LIMITS.file_reads)).toBe(true);
		expect(Object.isFrozen(LIMITS.file_reads.global)).toBe(true);
		expect(Object.isFrozen(LIMITS.concurrent_scans)).toBe(true);
		expect(Object.isFrozen(LIMITS.request_deadline_ms)).toBe(true);
	});

	it('throws on an attempted write, in strict mode', () => {
		expect(() => {
			(LIMITS as unknown as { max_bytes_per_response: number }).max_bytes_per_response = 1;
		}).toThrow(TypeError);
		expect(LIMITS.max_bytes_per_response).toBe(50000);
	});
});

describe('named constants agree with the published object', () => {
	it('exposes the byte and file ceilings', () => {
		expect(MAX_FILES_PER_REQUEST).toBe(LIMITS.max_files_per_request);
		expect(MAX_BYTES_PER_RESPONSE).toBe(LIMITS.max_bytes_per_response);
	});

	it('exposes the per-credential file-read bucket', () => {
		expect(FILE_READS_PER_CREDENTIAL_BURST).toBe(LIMITS.file_reads.per_credential.burst);
		expect(FILE_READS_PER_CREDENTIAL_REFILL_PER_SECOND).toBe(
			LIMITS.file_reads.per_credential.refill_per_second,
		);
	});

	it('exposes the global file-read bucket', () => {
		expect(FILE_READS_GLOBAL_BURST).toBe(LIMITS.file_reads.global.burst);
		expect(FILE_READS_GLOBAL_REFILL_PER_SECOND).toBe(LIMITS.file_reads.global.refill_per_second);
	});

	it('exposes both concurrent-scan caps under distinct names', () => {
		expect(CONCURRENT_SCANS_PER_CREDENTIAL).toBe(LIMITS.concurrent_scans.per_credential);
		expect(CONCURRENT_SCANS_GLOBAL).toBe(LIMITS.concurrent_scans.global);
		expect(CONCURRENT_SCANS_PER_CREDENTIAL).not.toBe(CONCURRENT_SCANS_GLOBAL);
	});

	it('exposes the deadline and the in-flight wait', () => {
		expect(REQUEST_DEADLINE_MS_DEFAULT).toBe(LIMITS.request_deadline_ms.default);
		expect(REQUEST_DEADLINE_MS_CEILING).toBe(LIMITS.request_deadline_ms.ceiling);
		expect(IN_FLIGHT_WAIT_MS).toBe(LIMITS.in_flight_wait_ms);
	});
});

describe('the published limits are internally coherent', () => {
	it('keeps the global read budget at or above the per-credential one', () => {
		expect(LIMITS.file_reads.global.burst).toBeGreaterThanOrEqual(
			LIMITS.file_reads.per_credential.burst,
		);
		expect(LIMITS.file_reads.global.refill_per_second).toBeGreaterThanOrEqual(
			LIMITS.file_reads.per_credential.refill_per_second,
		);
	});

	it('keeps the global scan cap at or above the per-credential one', () => {
		expect(LIMITS.concurrent_scans.global).toBeGreaterThanOrEqual(
			LIMITS.concurrent_scans.per_credential,
		);
	});

	it('keeps the deadline ceiling at or above the default', () => {
		expect(LIMITS.request_deadline_ms.ceiling).toBeGreaterThanOrEqual(
			LIMITS.request_deadline_ms.default,
		);
	});

	it('keeps the in-flight wait below the default deadline, so a slot can still arrive', () => {
		expect(LIMITS.in_flight_wait_ms).toBeLessThan(LIMITS.request_deadline_ms.default);
	});
});