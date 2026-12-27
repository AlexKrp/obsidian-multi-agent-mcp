# Audit — Obsidian API surface

**What was audited.** Every call this repository makes into the Obsidian API: the
plugin manifest, the lifecycle in `src/main.ts`, the declarative settings tab,
and the four modules under `src/integrations/` that are the only code allowed to
name Obsidian types. `node_modules/obsidian` is pinned to `1.13.1`, and every
`@since` floor below was read out of that package's `obsidian.d.ts` rather than
from prose.

**Revision.** `823b7dd`, working tree clean at the time of the audit except for
this document. No commit was made.

**Docs checked against.** The published Obsidian API reference as served on
2026-10-10: [Vault](https://docs.obsidian.md/Reference/TypeScript+API/Vault),
[MetadataCache](https://docs.obsidian.md/Reference/TypeScript+API/MetadataCache),
[PluginSettingTab](https://docs.obsidian.md/Reference/TypeScript+API/PluginSettingTab),
[SettingTab](https://docs.obsidian.md/Reference/TypeScript+API/SettingTab), and
the [plugin guidelines](https://docs.obsidian.md/Plugins/Releasing/Plugin+guidelines).

**Commands run.** `task lint` → `PASS`. `task typecheck` → `PASS`.
`task e2e:status` → `FAIL` (no isolated Obsidian running), so nothing in this
document was confirmed against a live editor.

**Not audited.** The Hono/HTTP surface — routing, middleware, envelopes, budgets,
the OpenAPI generator — is covered separately in `docs/internal/audit-hono-http.md` and is
deliberately out of scope here except where it touches the Obsidian API
(the listener's bind lifecycle and the transport settings the settings tab owns).
The MCP adapter does not exist. Write paths do not exist: nothing in `src/` calls
`vault.modify`, `vault.append`, `vault.create`, `vault.delete`, `vault.rename`,
`vault.process`, or `FileManager.processFrontMatter`, so every statement about
writes here is about the *absence* of a write path, not its correctness.
`../obsidian-api` and `../obsidian-mcp-rest` were not opened.

---

## Method

Every finding was produced by opening the file and reading the control flow, not
by reading the comment above it. Where a claim depended on Obsidian's behaviour
rather than its signature, the behaviour was either taken from the published
reference or listed in section 6 as unverified.

Three things I could not do, stated rather than glossed:

1. **I did not run the plugin.** No Obsidian instance is available, so nothing
   here is confirmed against a live vault. Section 6 is the checklist that would
   close the gap.
2. **I did not lower `minAppVersion` to prove the lint rule fires.** That would
   mean editing `manifest.json`, which is outside this audit's write scope. The
   rule's behaviour is instead established by reading its source
   (`node_modules/eslint-plugin-obsidianmd/dist/lib/rules/noUnsupportedApi.js`).
3. **I did not measure event-loop cost.** The performance findings are read from
   the allocation pattern in the code, not from a profile.

---

## Severity

| Level | Meaning |
| --- | --- |
| `BLOCKER` | Ships broken, corrupts data, or violates a stated security default. |
| `HIGH` | Incorrect Obsidian API usage that will fail or misbehave at runtime. |
| `MEDIUM` | Correct today but fragile, or an internal-access/tightening issue. |
| `LOW` | Style, clarity, or a doc-staleness issue. |
| `INFO` | A verification note, or a claim I could not fully confirm. |

**No `BLOCKER` was found.** Nothing in the audited surface corrupts data, and the
write path that would carry that risk does not exist yet.

---

## Verdict

| Area | Severity | Summary |
| --- | --- | --- |
| `manifest.json` / `minAppVersion` | `LOW` | `1.13.0` is correct and forced by a specific API; the floor is genuinely enforced by lint. |
| Vault file access | `HIGH` | `cachedRead` is called with no plaintext gate, so a binary file returns mojibake rather than a typed refusal. |
| `metadataCache` | `MEDIUM` | Correct usage throughout; the link-table deep copy is unbudgeted per request. |
| `workspace` / views | `INFO` | None used. No view, no leaf, no `onLayoutReady` requirement, nothing to leak. |
| Internals quarantine | `LOW` | One file reaches `app.plugins`, through a named interface with runtime guards. Exactly as `AGENTS.md` claims. |
| Lifecycle / teardown | `MEDIUM` | Teardown is registered after an `await`, and one unload callback accumulates per rebind. |
| Path policy | `HIGH` | The `absolute` rejection is unreachable in the production configuration. |
| Settings UI | `LOW` | Correct 1.13.0 declarative usage; one window-compatibility warning stands. |
| Security posture (Obsidian surface) | `INFO` | No `any`, no plaintext credential, no third-party error text, no vault-content logging. |

---

## Findings

### OBS-API-001 — HIGH — the `absolute` path rejection cannot fire in production

**Where.** `src/core/vault/paths.ts:277-283`, composed at `src/main.ts:350`.

**What the code does.** `analyse()` derives every policy decision from the output
of the injected normaliser, not from the caller's raw string:

```ts
// src/core/vault/paths.ts:277
function analyse(rawInput: string, normalise: PathNormaliser): PathAnalysis {
	const input = normalise(rawInput);
	const collapsed = input.replace(SEPARATOR_RUN, '/');
	const rooted = LEADING_SEPARATOR.test(input) || DRIVE_ROOT.test(collapsed);
```

**What the docs say.** [The plugin guidelines](https://docs.obsidian.md/Plugins/Releasing/Plugin+guidelines#Use+normalizePath()+to+clean+up+user-defined+paths)
state that `normalizePath` "Removes leading and trailing forward and backward
slashes". The repository's own parity table records the same fact:

```ts
// tests/unit/paths.test.ts:404
// A leading separator is stripped.
['/Projects/Alpha.md', 'Projects/Alpha.md'],
```

**Why it matters.** Production passes Obsidian's own function:

```ts
// src/integrations/obsidian-path.ts:57
export const obsidianNormalise: PathNormaliser = normalizePath;
// src/main.ts:350
pathNormaliser: obsidianNormalise,
```

So `normalizeVaultPath('/Projects/Roadmap.md', obsidianNormalise)` normalises to
`'Projects/Roadmap.md'` *before* `LEADING_SEPARATOR` is tested, `rooted` is
`false`, and the call returns a relocated vault-relative path instead of throwing
`INVALID_PATH` with `details.reason: "absolute"`. The same applies to a UNC root:
`\\\\server\\share` becomes `server/share` and is accepted.

The refusal is therefore published and unreachable. `PathRejectionReason` at
`src/core/vault/paths.ts:56-61` and the message table at `:401-410` both name
`absolute`, and `docs/internal/security.md` promises it. An agent that sends an absolute
path gets either a silently relocated lookup or a `404 NOTE_NOT_FOUND` — a wrong
answer wearing a success shape. The drive-letter arm (`DRIVE_ROOT`) survives,
because `C:/x` keeps its colon; only the leading-separator and UNC arms are dead.

Two unit tests straddle this and cannot both hold:

```ts
// tests/unit/paths.test.ts:26 — every test in the file pins the fallback
const normalise: PathNormaliser = nfcNormalise;
// tests/unit/paths.test.ts:200 — passes only because nfcNormalise keeps the slash
expectRejected(() => normalizeVaultPath('/Cafe\u0301/Alpha.md', normalise), 'absolute');
```

No test in the repository exercises `normalizeVaultPath` with
`obsidianNormalise`, which is the only normal form a real install ever uses.

This also falsifies the agreement claim in the composition root:

```ts
// src/adapters/http/app.ts:159-161
// it with `obsidianNormalise` to delegate to the real thing rather than to our prediction of
// it — now a preference rather than a risk, because the probe says the two are the same.
```

They are not the same. They agree on NFC and on U+00A0, and they disagree on
leading and trailing separators — which is precisely what `rooted` reads.

**Fix.** Decide which contract is intended, then make it true. The smaller change
is to judge the root marker on the raw input, before normalisation:

```ts
// src/core/vault/paths.ts — in normalizeVaultPath, ahead of the analyse() call
const rawRooted =
	LEADING_SEPARATOR.test(input) || DRIVE_ROOT.test(input.replace(SEPARATOR_RUN, '/'));
if (rawRooted) {
	throw invalidPath('absolute', false, operation);
}
```

Whichever way it goes, add a test that runs the policy with `obsidianNormalise`
and one with `nfcNormalise` over the same table, so the two normal forms can
never be assumed equal again.

---

### OBS-API-002 — HIGH — `cachedRead` is called with no plaintext gate

**Where.** `src/integrations/obsidian-vault.ts:293-305`.

```ts
// src/integrations/obsidian-vault.ts:293
return vault
	.cachedRead(file)
	.then((content) => ({
		content,
		size: Buffer.byteLength(content, 'utf8'),
		mtime: file.stat.mtime,
	}))
```

**What the docs say.** [The Vault reference](https://docs.obsidian.md/Reference/TypeScript+API/Vault)
describes `cachedRead` as "Read the content of a **plaintext** file stored inside
the vault", and `readBinary` is the separate call for everything else.

**Why it matters.** `getFileByPath` resolves any `TFile`, extension irrelevant,
and nothing between it and `cachedRead` checks one. `normalizeVaultPath` applies
a path *shape* policy only — there is no extension rule anywhere in
`src/core/vault/paths.ts`. So `GET /v1/note?path=Attachments/diagram.png`
reaches `cachedRead` with a PNG.

The observable consequence is a self-contradicting response rather than an error:
UTF-8 decoding of arbitrary bytes yields U+FFFD, so `content` is mojibake, the
`size` this code reports (`Buffer.byteLength` of the decoded string) cannot
match `stat.size`, `parseNote` finds no frontmatter and no headings, and the
agent receives a confident "this note is empty" for a file that is neither empty
nor a note. This repository treats a wrong answer wearing a success shape as the
failure mode it is organised against, so it is graded accordingly.

**Fix.** Gate on the extension at the port boundary, not in the route, so no
caller can bypass it — `vault-vault.ts` already projects `file.extension` from
the `TFile` rather than deriving it. Refuse with a typed code
(`UNSUPPORTED_MEDIA_TYPE` or a note-specific code added to `docs/internal/api-contract.md`
in the same change) before `cachedRead`, and say so in the recovery hint.

---

### OBS-API-003 — MEDIUM — teardown is registered after the `await` it depends on

**Where.** `src/main.ts:137` and `src/main.ts:378`.

```ts
// src/main.ts:137
await this.startListener();
...
// src/main.ts:353 — the await that separates them
const handle = await startListener({ host: ..., port: ... }, { ... });
...
// src/main.ts:378
this.register(() => {
	this.listener?.stop();
});
```

**Why it matters.** The file's own header states the intent: teardown through
`this.register` is deliberate because "a teardown path that only runs when
someone remembers to call it is how a plugin reload leaves a port held and the
next load reporting `PORT_IN_USE` against itself." That is exactly what happens
if unload interleaves with the bind. `startListener` awaits `validateBinding` and
then `serve`, so `this.register` executes a tick or more after the plugin's
`onload` promise was handed to Obsidian. A plugin disabled or updated in that
window is unloaded before the callback is registered; `Component.register` then
appends to a cleanup list that has already been drained, and nothing ever calls
`this.listener.stop()`.

The exposure is narrow — a user has to unload during a bind — but the failure it
produces is the one this file was written to prevent, and it is invisible until
the next load.

**Fix.** Register the teardown *before* the await, and have it read `this.listener`
at call time (which it already does):

```ts
// src/main.ts — at the top of startListener(), before any await
this.register(() => { this.listener?.stop(); });
```

---

### OBS-API-004 — MEDIUM — one unload callback accumulates per rebind

**Where.** `src/main.ts:378`, reached from `applyTransportSettings` at
`src/main.ts:217`.

Every transport save calls `stopListener()` then `startListener()`, and
`startListener()` registers a fresh unload callback each time. `stopListener()`
tears down the socket and the status subscriptions, but it cannot remove a
callback already handed to `Component`. A settings tab a user toggles twenty
times accumulates twenty closures, each of which will call `stop()` on whatever
`this.listener` happens to be at unload — harmless in effect, unbounded in count.

**Fix.** Register once, from `onload`, before the first `startListener()` call.
The callback already reads `this.listener` lazily, so a single registration is
sufficient and OBS-API-003's fix is the same edit.

---

### OBS-API-005 — MEDIUM — the Obsidian search adapter is unreachable, and a comment cites a function that is never called

**Where.** The Obsidian search adapter, since deleted (108 lines), and
`src/core/search/prefilter.ts:29`.

Production wires the pure-core fallback, not Obsidian's matcher:

```ts
// src/main.ts:263
matcher: createFallbackMatcher(),
```

`createObsidianMatcher` and `obsidianQuerySyntax` have no caller in `src/` or
`tests/`. Reporting a fallback provider is honest and correct — the reachable
behaviour is fine — but the module is untested and unreachable code that reads
as though it were the implementation.

The sharper half is the citation. `prefilter.ts` justifies its cache-miss
handling by appeal to a function that nothing calls:

```ts
// src/core/search/prefilter.ts:29
 * **A cache miss is an exclusion, not a guess.** `structureOrEmpty`'s own note in
 * `src/integrations/obsidian-vault.ts` settles the question this module would otherwise
```

`structureOrEmpty` (`obsidian-vault.ts:354`) has no caller. The prefilter does
the right thing on its own at `prefilter.ts:465-472` — a `null` cache entry
excludes the candidate and increments `unindexed` — but the argument rests on a
function the reader would have to go looking for.

**Fix.** Either wire `createObsidianMatcher()` and delete `createFallbackMatcher`
from the composition root, or delete the adapter until
the search feature is served. Either way, replace the `structureOrEmpty`
citation with the two lines of `prefilter.ts:465-472` that actually implement the
rule.

---

### OBS-API-006 — MEDIUM — the whole link graph is copied and frozen per request, unbudgeted

**Where.** `src/integrations/obsidian-vault.ts:337` →
`src/core/vault/ports.ts:225-247`.

```ts
// src/integrations/obsidian-vault.ts:337
return Promise.resolve(linkSnapshot(metadataCache.resolvedLinks, metadataCache.unresolvedLinks));
```

**Why it is right.** Copying and deep-freezing is the correct call —
[the reference documents `resolvedLinks` as a live map](https://docs.obsidian.md/Reference/TypeScript+API/MetadataCache)
that Obsidian mutates during resolution, and exposing it would let a traversal
watch keys appear underneath itself. `Object.freeze` is shallow, so freezing every
row as well is not optional.

**Why it is still a finding.** The copy is O(vault). `freezeTable` allocates and
freezes one object per source row, for both tables, synchronously, on the single
event loop the user is typing in. `GET /v1/note`, `/v1/note/structure`,
`/v1/note/links`, and `POST /v1/context` all pay it. The inbound walk that runs
immediately afterwards *is* budgeted by `max_inbound_rows`, so the copy is the
larger unbudgeted half of the same work.

**Fix.** Keep the copy — it is the right semantic — and give it a bound. Either
copy only the rows the request can reach, or charge the copy against the walk
budget and report `inbound: null` with an omission when the budget runs out
before the copy does. That is additive: no published field changes.

---

### OBS-API-007 — MEDIUM — the folder projection materialises a full ancestor chain per file

**Where.** `src/integrations/obsidian-vault.ts:101-130` and `:271`.

```ts
// src/integrations/obsidian-vault.ts:101
function folderOf(folder: TFolder): VaultFolder {
	return {
		path: folder.path,
		name: folder.name,
		parent: folder.parent === null ? null : folderOf(folder.parent),
	};
}
```

Every `fileOf()` call walks `file.parent` to the root and allocates a fresh
`VaultFolder` per level. `listMarkdownFiles()` maps the entire vault through it,
so a search over a 5,000-note vault at depth 3 allocates roughly 15,000 objects
synchronously, per request, and none of it is shared between files.

The port says folders exist for one thing: "A read needs a folder to report a
folder name and a path prefix." A path is one string; a chain of projected
objects is a strictly more expensive answer to the same question.

**Fix.** Narrow `VaultFolder.parent` to the enclosing folder's *path*, or
project the chain lazily. Whichever is chosen, the compile-time assertion at
`obsidian-vault.ts:84-86` must be updated with it — it currently proves the
projection is exactly `vault`, `children`, and `isRoot` short of the real
`TFolder`, and that proof is what makes the change safe to reason about.

---

### OBS-API-008 — LOW — the event-loop yield uses a bare `setTimeout`

**Where.** `src/main.ts:341-344` and `src/adapters/http/app.ts:260-262`.

```ts
// src/main.ts:341
yieldToEventLoop: () =>
	new Promise<void>((resolve) => {
		setTimeout(resolve, 0);
	}),
```

The Obsidian plugin guidelines' mobile/popout guidance asks for window-scoped
timers, and `obsidianmd/prefer-window-timers` flags both sites:

```
warning  Use 'window.setTimeout()' instead of 'setTimeout()' for popout window compatibility
  obsidianmd/prefer-window-timers
```

`task lint` passes because the rule is `warn`, so this does not block a commit.
It is a real compatibility gap in a popout window, not a false positive, and it
sits on the one mechanism the repository relies on to stay cooperative with the
editor's event loop.

**Fix.** Use `activeWindow.setTimeout`, which is Obsidian's own reference for the
window the plugin is currently in.

---

### OBS-API-009 — LOW — `AGENTS.md` describes a repository that no longer exists

**Where.** `AGENTS.md:6-9`.

```
The plugin is scaffolded: `manifest.json`, the esbuild/TypeScript/vitest toolchain,
and the core layer with the toggle registry and capability report exist. The HTTP
and MCP adapters do not.
```

The HTTP adapter is 21 files under `src/adapters/http/`, it is composed in
`src/main.ts`, and it is served. `src/integrations/` — which the same paragraph's
neighbours describe as absent — holds four modules. `.agent/skills/project/SKILL.md`
carries the same stale sentence.

Per `AGENTS.md`'s own rule ("If code and `docs/` disagree, that is a bug in one
of them — say which"), **the code is right and these two files are stale.** Left
alone here deliberately: this audit may not edit anything but itself.

---

### OBS-API-010 — LOW — a folder path and a missing path are indistinguishable

**Where.** `src/integrations/obsidian-vault.ts:266` →
`src/adapters/http/routes/note-read.ts:346-350`.

`getFileByPath` returns `TFile | null`, so a folder path returns `null` exactly as
a missing file does, and `snapshotOf` turns both into `NOTE_NOT_FOUND`. `TFolder`
is imported and projected for `VaultFile.parent`, so the type is present, but no
code path ever distinguishes "this path is a directory" from "this path does not
exist".

The consequence is a 404 for something that exists. The recovery hint
(`search_vault`) is reasonable, so the cost is small — but it is a wrong answer.

**Fix.** Either resolve with `getAbstractFileByPath` and answer a typed
"not a note" for `instanceof TFolder`, or state in `docs/internal/api-contract.md` that a
folder path is reported as `NOTE_NOT_FOUND` and why. The second is free.

---

### OBS-API-011 — INFO — `minAppVersion: 1.13.0` is correct, and here is what forces it

Every Obsidian API this repository calls, with the floor read out of
`node_modules/obsidian/obsidian.d.ts` (package `1.13.1`):

| Call | Site | `@since` |
| --- | --- | --- |
| `PluginSettingTab.getSettingDefinitions` | `settings.ts:112` | **1.13.0** |
| `PluginSettingTab.getControlValue` | `settings.ts:53` | **1.13.0** |
| `PluginSettingTab.setControlValue` | `settings.ts:82` | **1.13.0** |
| `SettingTab.update` | `settings.ts:98,103,108,230` | **1.13.0** |
| `Plugin.settings` | `main.ts:84,93,168` | **1.13.0** |
| `Vault.getFileByPath` | `obsidian-vault.ts:266,275` | 1.5.7 |
| `Vault.getMarkdownFiles` | `obsidian-vault.ts:271` | 0.9.7 |
| `Vault.cachedRead` | `obsidian-vault.ts:294` | 0.9.7 |
| `MetadataCache.getCache` | `obsidian-vault.ts:323` | 0.14.5 |
| `MetadataCache.getFirstLinkpathDest` | `obsidian-vault.ts:328` | 0.12.5 |
| `Component.register` | `main.ts:378` | 0.9.7 |
| `Plugin.addCommand` | `main.ts:115,129` | 0.9.7 |
| `Plugin.addSettingTab` | `main.ts:110` | 0.9.7 |
| `Plugin.loadData` / `saveData` | `main.ts:150,184` | 0.9.7 |
| `Notice` | `main.ts:121,133,393` | 0.9.7 |
| `normalizePath` | `obsidian-path.ts:57` | **untagged** |
| `prepareSimpleSearch` | the deleted adapter, line 73 | **untagged** |
| `MetadataCache.resolvedLinks` / `unresolvedLinks` | `obsidian-vault.ts:337` | **untagged** |

**The floor is 1.13.0, and the API that forces it is the declarative settings
API.** `PluginSettingTab.getSettingDefinitions`,
`PluginSettingTab.getControlValue`, `PluginSettingTab.setControlValue`, and
`SettingTab.update` all carry `@since 1.13.0` in the declaration file; every
other tagged call is at or below 1.5.7. `manifest.json`, `versions.json`, and
`package.json` agree on `0.0.0`, and `manifest:check` owns that agreement.

The three untagged APIs are recorded by hand in `docs/internal/tooling.md:98-102`, which
is the right thing to do and which I could not improve on. All three predate
1.0 in practice; `normalizePath` is present in every published reference.

---

### OBS-API-012 — INFO — how `no-unsupported-api` is configured, and exactly where it stops

`eslint.config.mts:43` spreads `obsidianmd.configs.recommended`. That enables
`obsidianmd/no-unsupported-api` at `error`
(`dist/lib/index.js:120`), type-checked, on every `.ts` file in the project.
`eslint-comments/no-restricted-disable` lists `obsidianmd/*`, so the rule cannot
be silenced inline without a lint failure. `task lint` passes.

I established the rule's reach by reading its source rather than by experiment,
because proving it fires requires lowering `minAppVersion` — an edit outside this
audit's scope. Four properties follow from the source and matter here:

1. **It reads `minAppVersion` from `manifest.json`** (line 36), so the manifest
   is the single source and `docs/internal/tooling.md:299-301` is correct that
   `manifest:check` does not need to duplicate the API-level check.
2. **It only sees `@since` tags.** `buildSinceMap` builds from
   `ts.getJSDocTags`, so an untagged symbol is skipped entirely. The three
   untagged APIs in OBS-API-011 are therefore unenforced — exactly as
   `docs/internal/tooling.md:88-93` states. The doc is accurate; I checked it against the
   rule rather than taking it on trust.
3. **It visits `MemberExpression`, `NewExpression`, `ClassDeclaration`
   superclasses, and `CallExpression` with an identifier callee** (lines 50-87).
   It does **not** visit type positions. So `override getSettingDefinitions():
   SettingDefinitionItem[]` in `src/settings.ts:112` is not itself checked — the
   floor is currently held by `this.update()` and `this.settings` elsewhere in
   the same file. Delete both and `minAppVersion` could be lowered without the
   linter objecting.
4. **It caches its `@since` map to `node_modules/.cache/eslint-plugin-obsidianmd/since-map.json`,
   keyed on the `obsidian` package version** (lines 276-339). Bumping the pin
   invalidates it correctly. Best-effort; a write failure is swallowed and the
   map is rebuilt, which is the right failure direction.

**The claim in `AGENTS.md:159-160` — that the rule "compares every Obsidian API
call against `minAppVersion` automatically" — is true for calls and false for
type positions and untagged symbols.** `docs/internal/tooling.md` states the narrower,
correct version. `AGENTS.md` should be aligned to it.

---

### OBS-API-013 — INFO — the published reference does not yet document the API that sets the floor

[PluginSettingTab](https://docs.obsidian.md/Reference/TypeScript+API/PluginSettingTab)
and [SettingTab](https://docs.obsidian.md/Reference/TypeScript+API/SettingTab) as
published on 2026-10-10 list only `display()` and `hide()`. `getSettingDefinitions`,
`getControlValue`, `setControlValue`, `update`, and `settingItems` — the entire
declarative surface this plugin's settings tab is built on — are absent from both
pages, though all five carry `@since 1.13.0` in the 1.13.1 declaration file.

So `minAppVersion: 1.13.0` is verifiable against the type declarations and the
running app, and **not** against the published API reference a reviewer would
reach for. Worth knowing before someone "corrects" the floor to the newest
documented value. The generated reference is produced by API Documenter from a
given `.d.ts` and evidently lags the 1.13 declarations.

---

### OBS-API-014 — INFO — two `no-global-this` warnings are false positives

```
warning  Avoid using 'global'. Use 'window' or 'activeWindow' for popout window compatibility
  src/core/limits.ts:58:11
  src/core/limits.ts:92:11
  src/core/ratelimit.ts:397:11
```

All three are interface members literally named `global`:

```ts
// src/core/limits.ts:90
export interface ConcurrentScanLimits {
	readonly per_credential: number;
	readonly global: number;
}
```

There is no global-object access on those lines and nothing to fix. Recorded so
nobody spends an afternoon on them. The rule cannot be disabled for this pattern
— `eslint-comments/no-restricted-disable` forbids disabling `obsidianmd/*` — so
these three warnings are permanent lint noise unless the field is renamed or the
rule is configured away at the plugin level.

---

### OBS-API-015 — INFO — there is no event-registration surface at all

A repository-wide search for `registerEvent`, `addChild`, `registerInterval`,
`registerDomEvent`, `.on(`, `workspace.`, `addRibbonIcon`, `registerView`,
`getLeaf`, and `setViewState` across `src/` returns exactly one hit:
`server.on('error', …)` at `src/adapters/http/listener.ts:330`, which is a Node
`Server`, not an Obsidian `Events`.

That means:

- **No listener-leak surface exists.** Nothing is registered against
  `vault`, `metadataCache`, `workspace`, or `window`, so nothing can leak.
- **No `onLayoutReady` is needed.** The [plugin guidelines](https://docs.obsidian.md/Plugins/Releasing/Plugin+guidelines)
  note that vault `create` events fire during load and that a handler wanting to
  avoid them should register inside `Workspace.onLayoutReady()`. With no vault
  events, `createApp` composing `app.vault` and `app.metadataCache` directly in
  `onload` (`main.ts:305`) is correct — both are live by the time plugins load.
- **The "don't detach leaves in `onunload`" rule has nothing to apply to.** No
  views, no leaves, no deferred views.

The listener's own `'error'` guard is the one asynchronous hazard in the codebase
and it is handled as the guidelines require: the subscription is installed in the
same tick as `serve()` returns, is never removed, and the call is contained
(`listener.ts:330-334`, `462-469`).

---

## Verified good

Each item was read in the implementation and checked against the cited source.

1. **Manifest shape and version agreement.** `manifest.json` carries every
   required field; `minAppVersion`, `manifest.json`, `versions.json`, and
   `package.json` all agree at `0.0.0` / `1.13.0`. `obsidian` is pinned to the
   exact version `1.13.1`, never `latest`, so a build is reproducible
   ([tooling guidance](https://docs.obsidian.md/Plugins/Releasing/Plugin+guidelines)).
2. **`minAppVersion` is the real floor**, forced by a named 1.13.0 API. See
   OBS-API-011 for the full table.
3. **`isDesktopOnly: true` is correct.** The bundle imports `node:net`
   (`listener.ts:46`), `@hono/node-server`, and uses `Buffer`
   (`obsidian-vault.ts:300`). None of that runs on mobile, and the manifest says
   so — which is also what switches off `obsidianmd/no-nodejs-modules`.
4. **No `any`, anywhere in `src/`.** Zero occurrences of `as any`, `: any`,
   `<any>`, `@ts-ignore`, or `@ts-expect-error`. The single double assertion
   (`dependencies-obsidian.ts:133`) is `as unknown as` on a declared structural
   interface, which is the deliberate quarantine rather than an escape from it.
5. **`app.plugins` is reached in exactly one file**, through a named local
   interface with every member optional and a runtime check before use
   (`dependencies-obsidian.ts:100-119,154-157`). The probe short-circuits to
   `false` rather than throwing — the correct behaviour on a per-request path —
   and checks `enabledPlugins` membership separately from the plugin object
   existing, which is the distinction that stops an installed-but-disabled plugin
   reading as available. `AGENTS.md`'s quarantine claim is true in the code, not
   only in the doc.
6. **`app.internalPlugins` is never touched**, by anything.
7. **The global `app` is never used.** Only `this.app`, at `main.ts:110,235,305`.
   This is the guidelines' first rule
   ([plugin guidelines](https://docs.obsidian.md/Plugins/Releasing/Plugin+guidelines#Avoid+using+global+app+instance)).
8. **All vault access goes through two ports in one file.**
   `src/integrations/obsidian-vault.ts` is the only module that names `TFile`,
   `TFolder`, `CachedMetadata`, `Vault`, or `MetadataCache`, and every import in
   it is `import type` — so it loads with no editor running.
9. **No `adapter.*` call anywhere.** The guidelines prefer the Vault API over the
   Adapter API for its serialisation and caching layers; the repository takes
   that advice without needing to be told twice.
10. **Files are resolved with `getFileByPath`,** never
    `getFiles().find(f => f.path === p)`, which the guidelines call out explicitly
    ([plugin guidelines](https://docs.obsidian.md/Plugins/Releasing/Plugin+guidelines#Avoid+iterating+all+files+to+find+a+file+by+its+path)).
11. **Content and structure never come from two non-atomic sources.**
    `snapshotOf` (`note-read.ts:346`) reads the bytes once and derives both the
    revision and the parse from that one string. `StructureReader.getStructure`
    is deliberately unused in the note routes, and the comment at
    `note-read.ts:27-31` explains why as an *absence*, which is the only way an
    absence can be enforced. The one cache-backed block carries
    `source: "metadata_cache"` **in the schema** (`note-read.ts:827`), so the
    provenance is contractual rather than documentary.
12. **`getCache(path)` rather than `getFileCache(file)`** for path-only queries
    (`obsidian-vault.ts:323`), which is the right call for a pre-filter that is
    asking "is this candidate gone?".
13. **The live link tables are never handed out.** `linkSnapshot` deep-copies
    and freezes every row (`ports.ts:225-247`), because
    [`resolvedLinks`](https://docs.obsidian.md/Reference/TypeScript+API/MetadataCache)
    is a live map Obsidian mutates during resolution and Obsidian exposes no
    backlink helper. A shallow freeze would have looked protected and been
    useless; this is not that.
14. **Pre-filtering reads no bytes.** `listMarkdownFiles()` is an in-memory
    listing and `getStructure` is a cache lookup, so a `path_prefix` or tag
    filter narrows 5,000 candidates to a few dozen at zero read cost. The
    module header at `prefilter.ts:10-16` gets the reasoning exactly right.
15. **`cachedRead` over `read` for display-only reads**, with the write-path
    reservation stated in the comment (`obsidian-vault.ts:284-287`). This is the
    documented split from the
    [Vault reference](https://docs.obsidian.md/Reference/TypeScript+API/Vault/cachedRead).
16. **The teardown shape is right**, even where the timing is not.
    `Component.register` is the guidelines' recommended mechanism, `stop()` is
    synchronous because `onunload` is, and no leaf is ever detached. OBS-API-003
    and OBS-API-004 are about *when* it is registered, not *how*.
17. **Commands carry no default hotkeys**, and no ribbon icon is added without a
    view behind it — both the guidelines' rules, both met deliberately with the
    reason written down (`main.ts:112-114`).
18. **Settings UI follows the Obsidian style rules**: sentence case throughout,
    no "Settings" in any group heading (`Status`, `Server`, `Features`,
    `Diagnostics`), and no top-level "General"/"Settings"/plugin-name heading.
    The first group is `Status`, which is what the guidelines ask for when a tab
    has more than one section.
19. **Nothing secret is persisted.** `PluginSettings` (`types.ts:216-234`) holds
    `features`, `debugLogging`, `restEnabled`, `restHost`, and `restPort`. No
    token, no key, no certificate. `saveData` writes exactly that object.
20. **Settings are narrowed field by field on load** (`main.ts:150-180`), with a
    comment stating why: the data file is user-writable and can be hand-edited,
    truncated, or left by an older build. A host of the wrong type or a port of
    `"1e5"` cannot reach the bind.
21. **Console output is `console.warn` only**, and only under `debugLogging` —
    including the unknown-feature-id warning at `main.ts:164-166`, which is
    itself gated on the same flag. The
    [guidelines](https://docs.obsidian.md/Plugins/Releasing/Plugin+guidelines#Avoid+unnecessary+logging+to+console)
    ask for nothing in the default configuration; this delivers that.
22. **No vault content is logged, at any severity.** The two `console.warn` sites
    emit a list of feature ids and a bind diagnostic. Neither can contain note
    text.
23. **Third-party error text never crosses the boundary.** `readFailed`
    (`obsidian-vault.ts:230-235`) collapses every Obsidian read failure to a
    fixed sentence, and the comment explains the real reason: Obsidian's read
    errors name absolute host paths, so forwarding one would hand a local
    process the user's home directory and vault location. Node bind errors get
    the same treatment at `listener.ts:244-269`, where only the error *code* is
    read and never the message.
24. **A caller-supplied rejected path is not echoed back** (`paths.ts:412-422`),
    while a path that *passed* the policy is echoed in `NOTE_NOT_FOUND`
    (`note-read.ts:405-413`). The distinction is drawn deliberately and the
    reasoning is on the page: a rejected string may carry host path segments,
    terminal escapes, or bidirectional overrides.
25. **A bind failure is visible to the user**, via `new Notice(...)` at
    `main.ts:393` and a rendered status row in the settings tab
    (`settings.ts:125-192`) — not only `console.error`'d, which is the failure
    mode this repository was built to avoid repeating.
26. **`main.js` is gitignored and untracked.** `git ls-files --error-unmatch
    main.js` fails; `.gitignore:31` excludes it; `eslint.config.mts:10` ignores
    it for linting. No generated bundle is in the repository.
27. **The toolchain gate is real.** `task typecheck` and `task lint` both pass,
    and the type check is in the fast tier. `tsconfig.json` runs `strict` with
    `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes`, so the
    `??`-instead-of-optional-key discipline in the settings and status code is
    compiler-enforced rather than a convention.

---

## Cannot verify without a running plugin

`task e2e:status` failed at audit time, so no isolated Obsidian was available.
Each item below is executable against `task e2e:up` and answers a question this
document had to leave open.

- [ ] **OBS-API-001** — call `normalizeVaultPath('/Projects/Roadmap.md',
      obsidianNormalise)` inside a running plugin and record whether it returns
      `'Projects/Roadmap.md'` or throws `INVALID_PATH`. The fix depends on which.
- [ ] **OBS-API-002** — `GET /v1/note?path=<a PNG in the vault>` against the test
      vault. Record whether `cachedRead` throws, returns U+FFFD mojibake, or is
      refused upstream. The severity of the fix does not change, but the error
      path does.
- [ ] **OBS-API-001, second half** — diff `normalizePath` against `nfcNormalise`
      over the full parity table in `tests/unit/paths.test.ts`, in a running
      plugin. Any divergence beyond leading/trailing separators widens the finding.
- [ ] **OBS-API-006** — time `linkSnapshot()` on a vault with ≥10,000 notes and
      ≥50,000 resolved links, and record the synchronous block length.
- [ ] **OBS-API-007** — time `listMarkdownFiles()` on the same vault. The
      allocation ratio against a bare `getMarkdownFiles().length` is the number
      that decides whether OBS-API-007 stays `MEDIUM`.
- [ ] **OBS-API-003** — disable the plugin while `startListener` is mid-bind and
      confirm whether the port is released on reload. The expected result today is
      that it is not.
- [ ] **OBS-API-008** — open the vault in a popout window and run a search that
      crosses a `SCAN_BATCH_SIZE` boundary. Confirm the yield still returns control
      to the correct window.
- [ ] **OBS-API-010** — `GET /v1/note?path=<a folder path>`; record whether
      `NOTE_NOT_FOUND` is the answer the contract should publish.
- [ ] **Settings tab** — open it on 1.13.0 and on the pinned app version.
      Confirm the declarative groups render, that `this.update()` called from an
      `async setControlValue` re-renders the status row, and that the tab appears
      in settings search.
- [ ] **Metadata cache miss** — create a file and query it before Obsidian has
      indexed it. Confirm `getCache` returns `null` and that `meta.scan.unindexed`
      reports it, rather than the candidate being read and matched.
- [ ] **`resolvedLinks` shape** — confirm whether a file with zero outbound links
      appears as a key with an empty row or is absent entirely. `rowTotal` handles
      both, but the `inbound` walk's cost model differs.

---

## Recommended order of work

| # | Item | Effort |
| --- | --- | --- |
| 1 | **OBS-API-001** — decide the `absolute` contract, then make `rooted` read the raw input. Add the two-normaliser test table. | 2–3 h, incl. deciding the contract |
| 2 | **OBS-API-002** — gate `cachedRead` on a plaintext extension at the port boundary; add the error code to `docs/internal/api-contract.md`. | 3–4 h |
| 3 | **OBS-API-003 + OBS-API-004** — one `this.register` call, moved before the await. The same edit fixes both. | 30 min |
| 4 | **OBS-API-005** — **done**: the adapter is deleted and the `structureOrEmpty` citation is replaced by the rule it stood for. | was 1 h |
| 5 | **OBS-API-006** — bound the link-table copy and report the omission when the budget runs out. Additive to the contract. | 3–4 h |
| 6 | **OBS-API-007** — narrow the folder projection; update the `TFolderUnportedIsOnlyTraversal` assertion with it. | 2 h |
| 7 | **OBS-API-012 / OBS-API-009** — align `AGENTS.md:159-160` and `AGENTS.md:6-9` with the code and with `docs/internal/tooling.md`. | 30 min |
| 8 | **OBS-API-008** — `activeWindow.setTimeout` at both sites. | 15 min |
| 9 | **OBS-API-010** — one line in `docs/internal/api-contract.md`, or a typed "not a note" error. | 10 min / 3 h |

Items 1 and 2 are the two that change what a client observes. Items 3 and 4 are
the cheapest real improvements in the list. Item 7 is bookkeeping, but it is the
one that stops the next agent from trusting a sentence that is already false.
