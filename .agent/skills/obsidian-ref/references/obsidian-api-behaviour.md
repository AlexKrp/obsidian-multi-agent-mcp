<!--
Scope: API behaviour that obsidian.d.ts does NOT document.
Type definitions verified against node_modules/obsidian/obsidian.d.ts, obsidian 1.13.1
(one exact version; no floating "latest"). Line numbers below are from that file.
Related: ../SKILL.md for the authority hierarchy this file depends on.
-->

# Obsidian API behaviour (not in `obsidian.d.ts`)

`obsidian.d.ts` is a **type** declaration file. It is authoritative for
signatures, types, and `@since` version floors, and it is **largely silent on
behaviour**: what a function does to its argument, when it throws, whether a
returned object is live, and what happens on the edges. This file records the
behaviour this project depends on that the `.d.ts` does not state.

## How to read this file

Every entry carries an **evidence tag**. Do not drop the tag when you quote it.

| Tag | Meaning |
| --- | --- |
| `[GUIDELINES]` | Stated in the official plugin guidelines. One copy only, at `../../obsidian-dev/references/plugin-guidelines.md`; cited by relative path, never copied, because two copies drift. |
| `[d.ts]` | Read directly from `obsidian.d.ts`. Cited by symbol and line, so it can be re-checked. |
| `[JUDGEMENT]` | This project's reasoning, not Obsidian's. Reasonable, arguable, and not a fact about Obsidian. |
| `[UNVERIFIED]` | Believed but **not confirmed against a running Obsidian**. Do not treat as fact. |

A behavioural entry is only trustworthy if it is `[GUIDELINES]` or `[d.ts]`.
Everything else is a hypothesis the reader must not inherit silently.

## Authority hierarchy

1. `node_modules/obsidian/obsidian.d.ts` — **signatures, types, `@since`
   floors.** Largely silent on behaviour.
2. Behaviour absent from the `.d.ts` must be **established deliberately** — from
   the plugin guidelines, from a recorded decision in this repository's `docs/internal/`,
   or from empirical verification against a real vault.

Sources used in this file, and what each one can settle:

- `../../obsidian-dev/references/plugin-guidelines.md` — `[GUIDELINES]`. The
  official review guidance, and the only prose source in this skill set that
  describes observable behaviour.
- `docs/internal/search.md`, `docs/internal/concurrency.md`, `docs/internal/security.md`,
  `docs/internal/open-decisions.md`, `docs/internal/write-model.md` — this repository's recorded
  decisions, cited as `[repo: docs/internal/x.md]`. They settle *what this project
  decided*, not what Obsidian does.
- Empirical verification against a real vault — the only thing that can settle
  behaviour the guidelines do not mention. Until it is done, mark the entry
  `[UNVERIFIED]`.

---

## `normalizePath`

**What `obsidian.d.ts` says: silent.** Lines 4603-4606 are the entire
declaration:

```ts
/**
 * @public
 */
export function normalizePath(path: string): string;
```

No prose, no `@since` tag, no behavioural description of any kind. The only
other occurrences of the symbol in the file are `@param` notes telling callers to
normalise first (lines 2016-2139) — which makes it look authoritative while
answering nothing.

**What it actually does** `[GUIDELINES]` — the only description in this skill
set is four words of comment in the plugin guidelines, at
`../../obsidian-dev/references/plugin-guidelines.md` § *Use normalizePath for
user-defined paths*:

> Cleans up slashes, removes leading/trailing slashes, handles non-breaking spaces, normalizes unicode

**Why this matters more than it looks.** The Unicode-normalisation and
non-breaking-space behaviour is load-bearing for path security, and it is the
behaviour that is easiest to miss, because the `.d.ts` that claims authority has
none of it. A second normaliser that reproduces "collapse slashes, strip
leading/trailing slashes" but omits Unicode normalisation or NBSP handling will
pass every casual test and still disagree with Obsidian on real filenames.

**Practical consequences:**

- Do not assume the normalisation form. "Normalizes unicode" does not say
  whether that is NFC, NFD, or NFKC. `[UNVERIFIED]`
- A non-breaking space is not a path separator and is not ordinary whitespace to
  a caller. If your code trims or splits on `\s`, note that JS `\s` does include
  `\u00A0` while Python-style and shell-style splitting do not. `[JUDGEMENT]`
- `normalizePath` is **not** a security control. It canonicalises; it does not
  decide what is allowed. Traversal and dot-segment denial are this repository's
  policy, layered on top — see `[repo: docs/internal/security.md]` § *Path policy*. Never
  treat "I called `normalizePath`" as the reason a path is safe. `[JUDGEMENT]`
- A relative `..` is still refused after normalisation even when it resolves
  inside the vault, because whether it is safe depends on a later resolver.
  `[repo: docs/internal/open-decisions.md]`, `[repo: docs/internal/security.md]`

**Needing empirical verification — HIGH.** `[UNVERIFIED]`

- The exact normalisation form.
- Which whitespace characters are converted, and to what.
- Whether a leading `~`, or a `.` segment, is preserved or stripped.

Run it in a real Obsidian against a disposable vault, and pin each answer as a
parity entry. A parity entry proven wrong is corrected in the same commit as the
implementation, never on its own.

**Version-gate blind spot.** `[d.ts]` `normalizePath` carries no `@since` tag.
`eslint-plugin-obsidianmd`'s `no-unsupported-api` rule reads a `@since` map from
the `.d.ts` and **skips any symbol absent from it**
(`dist/lib/rules/noUnsupportedApi.js` lines 113-116: `if (!sinceVersion) {
continue; }`). So the rule cannot tell you to raise `minAppVersion` for this
symbol. The same applies to `prepareSimpleSearch` and `resolvedLinks`. Treat
those three as manually version-checked.

---

## `Vault.process`

**What `obsidian.d.ts` says: partly documented, and the gap is exactly the part
that matters.** Lines 7495-7510:

```
* Atomically read, modify, and save the contents of a note.
* @param fn - a callback function which returns the new content of the note
  synchronously.
* @returns string - the text value of the note that was written.
* @since 1.1.0
```

So **synchronous return is documented** — `(data: string) => string`, and the
`.d.ts` says so in words. Do not go looking for a source that permits an async
callback; there is none, and the type forbids it.

**What it does not say** — silence on all three of:

- That the callback must **return synchronously** *in effect*, as a discipline,
  beyond the type. An `async` callback type-checks against nothing here but
  returns a `Promise` at runtime; the type makes it impossible, which is why
  this is safe rather than dangerous. `[JUDGEMENT]`
- **That throwing is the only way to abort.** Not documented for `Vault.process`.
- **What happens to the file when the callback throws.** Not documented.

`[JUDGEMENT]` The abort-by-throw reading is strongly supported *by contrast*, not
by an assertion. `FileManager.processFrontMatter` in the same `.d.ts` (lines
2936-2954) spells out the opposite shape explicitly — it takes
`(frontmatter: any) => void` and declares `@throws any errors that your callback
function throws`. So the API family does document abort-by-throw **where it
applies**, and it deliberately does not for `Vault.process`. Two readings survive:

1. The throw propagates and the file is left unwritten — the intended way to
   abort.
2. The write completes with whatever the callback returned before throwing, or
   the throw is swallowed and the file keeps its old content.

Reading 2 is the dangerous one, and nothing in the `.d.ts` rules it out.

**UNVERIFIED — HIGH.** `[UNVERIFIED]`

An empirical spike against a disposable vault is in progress to settle it. Until
it lands:

- Do not rely on abort-by-throw for correctness of a write. Revalidate inside
  the callback and return the content unchanged, so an abort is a no-op whether
  or not the throw is honoured. `[JUDGEMENT]`
- Keep the write model free of dependence on the answer. Per-file results and
  explicit partial-failure reporting cost nothing if reading 1 turns out to be
  right, and they are required anyway because `process` is atomic for one file
  and **not** across several. `[repo: docs/internal/concurrency.md]`,
  `[repo: docs/internal/write-model.md]`
- Never let a `REVISION_CONFLICT` abort depend on the throw propagating. Treat
  the check and the mutation as one synchronous block, so a failed check returns
  the original bytes.

**Scope of atomicity.** `[repo: docs/internal/concurrency.md]` `process` is atomic for a
single file, not across several. That is a property of this repository's write
model and the underlying filesystem, not something the `.d.ts` asserts.

**Preferred over read-modify-write** `[GUIDELINES]` —
`../../obsidian-dev/references/plugin-guidelines.md` § *Use Vault.process for
background file modifications*, which calls it "atomic and conflict-safe". Read
the Vault API over the Adapter API too, for the caching and serial-operation
reasons given there.

---

## `prepareSimpleSearch`

**What `obsidian.d.ts` says: documented as to shape, silent as to semantics.**
Lines 5254-5260:

```
* Construct a simple search callback that runs on a target string.
* @param query - the space-separated words
* @return fn - the callback function to apply the search on
* @public
```

`[d.ts]` It takes a string and returns a function over a string. That is a
**pure function over text**: no vault access, no file handles, no indexing, and
no state carried between calls. `prepareFuzzySearch` (lines 5244-5252) is the
same shape and explicitly warns that it is slower past a few thousand
invocations, recommending `prepareSimpleSearch` instead.

**What it does not say** `[UNVERIFIED]` — case sensitivity, diacritic folding,
what the `query` is split on, and how the space-separated words combine (all
terms, any term, ranked). Only the phrase "the space-separated words" implies
multi-term handling. Do not infer these; test them.

**The consequence that matters** `[repo: docs/internal/search.md]`, `[repo:
docs/internal/concurrency.md]`:

**Obsidian has no `Vault.search()`.** Verified: `grep -n "^\s\{4\}search" ` over
`obsidian.d.ts` returns no member named `search` on any class, and the only
occurrences of "search" in the file are `SearchComponent`, `SearchResult`,
`SearchMatches`, `renderMatches`, `renderResults`, `sortSearchResults`,
`prepareFuzzySearch`, `prepareSimpleSearch`, and UI `searchable` / `search`
settings fields.

So a lexical search **must obtain the text of every candidate file** and apply
the callback itself. A search is a bulk read, and every cost, contention, and
in-flight control in `[repo: docs/internal/concurrency.md]` follows from that one fact.
This is the difference between a search endpoint and a fan-out, and it is not
recoverable by choosing a different API.

**Practical consequences:**

- Narrow with the metadata cache **before** reading anything. A path-prefix, tag,
  or property filter can cut candidates at zero I/O. `[repo: docs/internal/concurrency.md]`
- Budget bytes and file reads, not result counts. `[repo: docs/internal/product.md]`
- Report index freshness and any fallback explicitly; never label lexical
  results as semantic. `AGENTS.md`, architecture invariants.

**Version-gate blind spot.** `[d.ts]` No `@since` tag, so `no-unsupported-api`
skips it — see the note under `normalizePath`.

---

## `metadataCache.resolvedLinks`

**What `obsidian.d.ts` says: shape only.** Lines 4433-4438:

```
* Contains all resolved links. This object maps each source file's path to an
  object of destination file paths with the link count.
* Source and destination paths are all vault absolute paths that comes from
  `TFile.path` and can be used with `Vault.getAbstractFileByPath(path)`.
* @public
resolvedLinks: Record<string, Record<string, number>>;
```

**Not documented** — nothing about mutability, liveness, or copy-on-read. A bare
`Record` gives no hint that the object is the cache's own live state.

**Behaviour** `[JUDGEMENT]`, recorded in `[repo: docs/internal/open-decisions.md]`
(*Backlinks source*): the object is **live and mutable**, so it must be
**snapshotted before iterating**:

```ts
const resolvedLinks = structuredClone(app.metadataCache.resolvedLinks);
```

Iterating the live object while Obsidian mutates it mid-loop yields a torn
graph — some sources updated, others not — and the result depends on when the
loop happened to yield. The recorded decision is exactly this: *"`metadataCache.resolvedLinks`,
snapshotted before iterating"*, because *"Obsidian exposes no backlink helper, and
the object is live and mutable"*. This matches AGENTS.md's "The change journal is
the coordination substrate" stance: take a copy, reason about the copy.

**Obsidian exposes no backlink helper.** Verified: `grep -ni "backlink" ` over
`obsidian.d.ts` returns **no matches at all**. Building a backlink set means
inverting `resolvedLinks` yourself.

**Practical consequences:**

- Values are **link counts**, not lists. Inverting `Record<string,
  Record<string, number>>` gives `Record<destination, Record<source, count>>`,
  and the count is meaningful — do not flatten it away silently.
- Keys are vault-absolute paths from `TFile.path`. They are **not** normalised by
  the `.d.ts` and not guaranteed to match a caller-supplied string; run them
  through the path policy before trusting them. `[JUDGEMENT]`
- The cache is eventually consistent. Report staleness rather than implying a
  complete graph. `[repo: docs/internal/concurrency.md]`
- `unresolvedLinks` (lines 4439-4444) has the same shape and the same caveats.

**Version-gate blind spot.** `[d.ts]` No `@since` tag, so `no-unsupported-api`
skips it — see the note under `normalizePath`.

---

## `getFileCache` + `cachedRead` are not atomic

**What `obsidian.d.ts` says:** `[d.ts]`

- `getFileCache(file: TFile): CachedMetadata | null` — line 4417,
  `@since 0.9.21`. **Silent** on when it returns `null` or how fresh it is.
- `cachedRead(file: TFile): Promise<string>` — lines 7413-7420,
  `@since 0.9.7`. Documented only in terms of *when to choose it*: "Use this if
  you only want to display the content to the user. If you want to modify the
  file content afterward use `Vault.read`".
- `Vault.read(file)` — lines 7405-7412, `@since 0.9.7`: "directly from disk. Use
  this if you intend to modify the file content afterwards."

**Not documented:** that the two calls can be interleaved by a write, and
nothing warns that mixing them is unsafe.

**Behaviour** `[repo: docs/internal/concurrency.md]` § *Snapshot consistency*: a logical
"read a note" is normally these two calls in sequence, and **they are not
atomic**. The file can change between them, so the content and the headings,
properties, and links describing it can come from different revisions.

**Why that is a correctness bug, not a caching nuance** — the recorded reasoning
in `docs/internal/concurrency.md`, condensed: an agent that reads a note, derives a
section edit from its headings, and writes it back will corrupt the note, and
will do so *confidently*, because both halves of its input were internally
plausible.

**The rule** `[repo: docs/internal/concurrency.md]`, `AGENTS.md`:

- **The metadata cache is a search index and a graph store, never a source of
  truth for content.**
- **Note reads derive structure from the exact bytes being returned.** Parse
  properties out of the content you just read, with the project's own parser,
  not from `getFileCache`. `[repo: docs/internal/open-decisions.md]`
- `getFileCache` is fine for **pre-filtering** a candidate set, where a slightly
  stale answer only changes which files get read.
- Use `cachedRead` to display and `Vault.read` before modifying, per the `.d.ts`
  guidance above — not to obtain a coherent content-plus-structure pair.

**`@since` note.** `[d.ts]` `docs/internal/tooling.md` records `cachedRead` at 0.9.7,
which matches the `.d.ts`.

---

## `FileManager.processFrontMatter` vs manual YAML parsing

**What `obsidian.d.ts` says: well documented, and the sharpest contrast in the
file.** Lines 2929-2954:

```
* Remember to handle errors thrown by this method.
* @param file - the file to be modified. Must be a Markdown file.
* @param fn - a callback function which mutates the frontmatter object
  synchronously.
* @throws YAMLParseError if the YAML parsing fails
* @throws any errors that your callback function throws
* @since 1.4.4
processFrontMatter(file: TFile, fn: (frontmatter: any) => void, options?: DataWriteOptions): Promise<void>;
```

Three things to take from it:

- **It declares its throws, including callback throws.** This is the contrast
  that makes the `Vault.process` gap visible. Where abort-by-throw applies, this
  `.d.ts` says so.
- **`fn` returns `void`.** You mutate the object in place; there is no return
  value. `[d.ts]`
- **`fn` takes `any`.** `processFrontMatter` is an untyped island in an
  otherwise typed API. Narrow at the boundary; do not let `any` propagate.
  `[JUDGEMENT]`

**Prefer it for editing** `[GUIDELINES]` —
`../../obsidian-dev/references/plugin-guidelines.md` § *Use
FileManager.processFrontMatter for properties*: "Don't parse YAML manually. This
method is atomic and ensures consistent formatting."

**But this project parses frontmatter itself anyway, on purpose.**
`[repo: docs/internal/open-decisions.md]` (*Frontmatter parsing*) uses Obsidian's `parseYaml` on the text of the note because:

- A value must read as Obsidian shows it. Inside, `parseYaml` is the `yaml` package.
- The snapshot guarantee requires properties to be parsed **from the bytes a
  response returns**, never from the eventually-consistent metadata cache.

So the two are not in conflict: `processFrontMatter` for **writing**,
`parseYaml` over the exact bytes for **reading**. `[JUDGEMENT]` The line between
them is that a response must be internally consistent with itself, and
`processFrontMatter` cannot give that, because it writes through the cache.

**The naming quirk.** `[GUIDELINES]` The plugin guidelines state it directly, at
`../../obsidian-dev/references/plugin-guidelines.md` § *Use
FileManager.processFrontMatter for properties*:

> Note: Obsidian calls this "properties" in the UI, though the API method name
> uses "FrontMatter".

So: **"properties" is the user-facing term; "frontmatter" is the API term.** Use
"properties" in every response field, contract schema, and user-visible string —
`properties`, never `frontmatter`. Reserved names in this project, all in
`AGENTS.md` and `.agent/skills/project/SKILL.md`: the `properties` response
field, the `.agent/skills/project/SKILL.md` rule *"`properties`, not
`frontmatter`"*, and the path-normalisation and frontmatter-parsing rows in
`[repo: docs/internal/open-decisions.md]`.

**Version-gate note.** `[d.ts]` `@since 1.4.4`, matching `docs/internal/tooling.md`.

---

## `Vault.getFileByPath` vs iterating `getFiles()`

**What `obsidian.d.ts` says:** `[d.ts]` `getFileByPath(path: string): TFile |
null` — lines 7343-7351, `@since 1.5.7`:

```
* Get a file inside the vault at the given path.
* Returns `null` if the file does not exist.
* @param path
```

`@param path` is **empty**. The `.d.ts` does not say whether the path is
normalised, whether it must include the extension, or whether the comparison is
case-sensitive.

- `getFolderByPath` (lines 7352-7360) and `getAbstractFileByPath` (from line
  7361, `@since 1.5.7`) are the folder and union siblings. `getAbstractFileByPath`
  is the one that documents its parameter — "vault absolute path to the folder or
  file, with extension, case sensitive" — so **`getAbstractFileByPath` documents a
  constraint that `getFileByPath` leaves unstated.** `[JUDGEMENT]` Assuming they
  share the rule is reasonable; verifying it is better.
- Line 6307: resolve a `SettingFileControl` value with
  `Vault.getFileByPath()`, and note that control persists the path *including*
  extension (e.g. `folder/note.md`). `[d.ts]`, `@since 1.13.0`.

**Prefer the lookup, never the scan** `[GUIDELINES]` —
`../../obsidian-dev/references/plugin-guidelines.md` § *Don't iterate all files to
find by path*, which shows the `getFiles().find(f => f.path === filePath)`
antipattern and the three correct lookups by path. The stated reason is
efficiency: "inefficient for large vaults".

**Practical consequences:**

- Normalise the argument first. Every caller-supplied path goes through the path
  policy before it reaches `getFileByPath` — `[repo: docs/internal/security.md]` § *Path
  policy*. `[JUDGEMENT]` A lookup that silently fails on a normalised-vs-raw
  mismatch returns `null` and looks identical to a missing file, which is exactly
  the kind of quiet wrong answer an agent cannot detect.
- `null` means *not found*, and nothing else. It is not an error, and it is not
  permission-related. Distinguish `null` from a thrown error at the boundary.
- Do not use the lookup as a path validator. It answers "does this exist", not
  "is this allowed".
- Reach for `getFiles()` only to **enumerate**, never to resolve one path.
  `[JUDGEMENT]`

**Version-gate note.** `[d.ts]` `@since 1.5.7`. Comfortably under this project's
`minAppVersion` of 1.13.0, and listed in `[repo: docs/internal/tooling.md]`'s floors
table.

---

## What `obsidian.d.ts` is good for

So the hierarchy is used in the right direction: the `.d.ts` **is** authoritative,
just not for this. Use it for the question it can answer.

| Question | `.d.ts` |
| --- | --- |
| Does this method exist, and what is its signature? | Authoritative |
| What version introduced it? | Authoritative when `@since` is present; **absent** for `normalizePath`, `prepareSimpleSearch`, `resolvedLinks` |
| What does it return? Type-level, yes. Semantically, no. | Type only |
| When does it throw? | Only `processFrontMatter` says so |
| Is the result a copy or the live object? | **Never says** |
| Is it safe to interleave with a write? | **Never says** |
| What are the matching semantics of a search callback? | **Never says** |

Record every behaviour you establish by testing. An entry that says
`[UNVERIFIED]` and names the experiment is worth more than one that asserts a
guess, because it tells the next reader what is still unknown.