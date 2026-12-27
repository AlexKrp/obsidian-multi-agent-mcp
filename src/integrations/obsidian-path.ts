/**
 * The Obsidian-backed implementations of the core's integration ports.
 *
 * Everything under `src/core/` imports nothing from `obsidian`, which is what
 * makes the core testable without a running Obsidian. This directory is the
 * boundary: it is the only place allowed to reach the real API, and it does so
 * on behalf of a port the core declares. The precedent is `DependencyProbe`,
 * which the core declares and which `main.ts` injects.
 *
 * A port exists because the core needs a *capability* whose correct
 * implementation only Obsidian can supply — not because the core cannot import
 * anything. The distinction matters: capability belongs behind a port so it can
 * be verified and replaced, not hidden so the type checker stops complaining.
 */

/**
 * Obsidian's own path normal form.
 *
 * `normalizePath` is undocumented in `obsidian.d.ts` — it carries only an
 * `@public` tag and a bare signature — so this module does not claim to know what
 * it does. It wraps the real function so that:
 *
 * - the core keeps its no-`obsidian` invariant, and
 * - the one place that has to be right about Obsidian's behaviour is one file
 *   rather than a prediction spread across a module and its parity table.
 *
 * The behaviour itself is recorded in docs/internal/open-decisions.md, "Path normalisation
 * form", on external evidence: Obsidian's vault listing is NFC-normalised even
 * where macOS returns NFD from the filesystem. A 1.13.5 regression had the file
 * watcher compare a raw NFD event name against an NFC listing and made notes
 * vanish from search and the file explorer.
 *
 * **Unverified against a real Obsidian.** `obsidian.d.ts` carries no `@since`
 * tag for this function, so neither the linter nor the type system can confirm
 * anything about it. The pending vault spike is what turns this from a documented
 * expectation into a verified fact; until then `nfcNormalise` in
 * `src/core/vault/paths.ts` remains the default, and this is the implementation
 * that replaces it.
 *
 * Deliberately NOT delegated: the path *policy* — rejecting `..`, a dot-prefixed
 * segment, an absolute path, or an empty one. Obsidian has no opinion on whether
 * a caller-supplied traversal segment is acceptable, and that judgement stays in
 * core where it can be tested without a runtime.
 */

import { normalizePath } from 'obsidian';

import type { PathNormaliser } from '../core/vault/paths.js';

/**
 * The normal form Obsidian itself applies.
 *
 * Typed as `PathNormaliser` rather than as Obsidian's own signature so that the
 * core's contract is the one being satisfied. If Obsidian's signature changes,
 * this is the single line that fails to compile.
 */
export const obsidianNormalise: PathNormaliser = normalizePath;