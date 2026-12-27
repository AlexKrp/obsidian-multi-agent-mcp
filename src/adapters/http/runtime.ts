/**
 * The runtime counters `GET /v1/health` reports.
 *
 * ## Why this is a seam and not a live reading
 *
 * docs/internal/concurrency.md specifies a global in-flight cap and a monotonic
 * `vault_revision` counter that search results are cached against, and
 * `src/core/ratelimit.ts` implements the counter behind them. Neither is composed
 * into the app yet — T15 owns the first scanner and T17 the listener — so health
 * has nothing to read.
 *
 * The two wrong answers were to import the limiter and construct one, or to read
 * a module-level singleton. Constructing one would report `0` forever while
 * pretending to be live, and a singleton would be shared by every app in the
 * process, so two tests — or a test and the plugin — would see each other's
 * counts. A two-method port reports the truth in both cases: **zero scans are in
 * flight and the vault has not changed, because nothing in this build runs a scan
 * or writes.** When T15 arrives it composes the real limiter here and the number
 * starts moving.
 *
 * ## Read per request, never cached
 *
 * docs/internal/transport.md's hot-application rule applies to counters as much as to
 * toggles: a cached count is a lie with a timestamp on it. Both methods are
 * expected to be trivial and synchronous — a health check that awaited anything
 * would be a health check that can fail for the wrong reason.
 *
 * This belongs in `src/core/` alongside `src/core/ratelimit.ts` when the limiter
 * is composed; it is declared here for the same reason as the journal, and for the
 * same reported reason.
 */

export interface RuntimeStatus {
	/** Scans currently holding an in-flight slot, across every credential. */
	inFlightScans(): number;
	/** The monotonic vault revision the result cache is keyed on. */
	vaultRevision(): number;
}

/**
 * The honest zero: no scan is running and no write has happened.
 *
 * A named constant rather than a default parameter so a reader of a health response
 * can tell which number came from a limiter and which came from here.
 */
export const NO_RUNTIME: RuntimeStatus = Object.freeze({
	inFlightScans: () => 0,
	vaultRevision: () => 0,
});