# Open decisions

Every decision that shapes the contract, with its reasoning. An entry is not
finished until the reasoning survives without the conversation that produced it.

Status values:

- **Settled** — decided and binding. Changing it is a contract change.
- **Provisional** — a working default, safe to reverse, not load-bearing.
- **Open** — genuinely undecided, with the trigger that would close it.
- **Rejected** — considered and declined. Recorded so it is not re-litigated.

## Settled

### Identity and platform

| Decision | Choice | Why |
| --- | --- | --- |
| Product name and plugin ID | Multi-Agent MCP / `multi-agent-mcp`, in the repository `AlexKrp/obsidian-multi-agent-mcp` | Obsidian refuses "obsidian" in a plugin's name and ID, so "Agentic Obsidian" could not be published. Renamed on 2026-12-26, before the first release |
| First release | 0.1.0, on 2026-12-26 | From here on `v1` is published, so removing or renaming anything in it needs `v2`. The two rows below that changed `v1` in place were allowed only because nothing had been released |
| License | MIT, chosen on 2026-12-26 | The repository is private for now and becomes open source later |
| `isDesktopOnly` | `true` | Mobile Obsidian runs on Capacitor with no Node runtime, so a listener cannot exist there. A desktop-only manifest is honest; the alternative is a plugin that loads on mobile and silently does nothing |

### Contract

| Decision | Choice | Why |
| --- | --- | --- |
| HTTP stack | `hono` + `@hono/node-server` | Already in the official MCP SDK's dependency tree, so the MCP adapter shares the stack instead of introducing a second framework |
| Contract source | `zod` schemas via `@hono/zod-openapi` | The document is generated from the routes, so it cannot drift. Also yields runtime validation and handler types from one definition |
| Frontmatter parsing | Obsidian's own `parseYaml` and `stringifyYaml`, handed to the core by `src/main.ts` | A value then reads as Obsidian shows it. The snapshot guarantee requires properties to be parsed from the bytes a response returns, never from the eventually-consistent metadata cache. Two exceptions stay ours: text such as `85310e5` is not a number, and a `!!set` or `!!omap` becomes plain data. Obsidian 1.13.4 and 1.16.2 use the `yaml` package inside: 83 readings were the same, and 81 written values too with two options set. So the tests use that package, as a development dependency. This replaces `js-yaml`, chosen earlier in the belief that `yaml` reads values differently from Obsidian. Reading takes about 0.13 ms for a note instead of 0.015 |
| Exported contract | Generated OpenAPI 3.1, served authenticated, written to a checked-in `api/openapi.json` | Postman and Bruno import it natively. The reference project declared `/openapi.yaml` and shipped neither spec nor route |
| Contract enforcement | `task contract:check` — every route has a schema, no drift from the committed copy, no breaking change since `HEAD`, every error code and scope it names exists. A changed `info.version` skips the breaking-change comparison and announces the skip with both versions | Priority 1 is durable contracts. A rule nobody checks is a preference. The skip exists because a move to a new version namespace would otherwise be reported as "every path removed" forever, leaving disabling the gate as the only way forward — and a new namespace is precisely when the old paths must still be served under the new one, which a human has to verify |
| Canonical scope list | `src/core/auth/scopes.ts`, mirrored from the scope list in `docs/internal/credentials.md`; the toggle registry is validated as a subset of it | The core routes are not features and need scopes no toggle declares, and the documented list is deliberately wider than the registry. Making the registry the authority would force the core to invent a fake feature. What that still prevents — the registry inventing a scope — is what the rule was for |
| Dependencies recorded here | Enforced by `task contract:lint` | A runtime dependency is a product decision and must not be made silently |
| Published limit shape | Every limit with both a per-credential and a global form is published as a `per_credential` / `global` pair; a deadline is a `default` / `ceiling` pair | Publishing one number understated the global file-read bucket, which is the control that keeps the editor responsive. An agent reading `"concurrent_scans": 1` would conclude the cap was one scan, when the global cap is three and only the per-credential cap is one. A flat number is not a simplification when it hides the binding limit |
| Path normalisation | The project keeps its own normaliser rather than importing `normalizePath` | Everything under `src/core/` imports nothing from `obsidian`, so importing it would put the security boundary behind a runtime CI does not have. The cost is a second implementation that can drift, paid back with a parity table in `tests/unit/paths.test.ts` that pins one entry at a time to Obsidian's documented behaviour |
| Path normalisation form | **NFC**, plus U+00A0 converted to U+0020. Never NFKC | `normalizePath` is documented only as "normalizes unicode", naming no form, so this was settled on evidence. Three independent Obsidian reports establish that the vault's own listing is NFC-normalised while macOS returns NFD from the filesystem — including a 1.13.5/1.13.6 regression where a watcher compared a raw NFD event name against an NFC listing and made notes vanish from search and the file explorer. Separately, UAX #15 and the W3C Character Model both specify NFC for content compared for identity, and warn that NFKC "must not be blindly applied to arbitrary text" because it erases distinctions such as `①`→`1`, `ﬁ`→`fi`, and halfwidth katakana→fullwidth. Folding those would silently rewrite note filenames. NFC is composed, which is also what makes the result the shortest form Obsidian's index is keyed on. U+00A0 alone is converted, because it is the only space the documented behaviour names; U+2000–U+200A, U+202F, U+205F and U+3000 are legal filename characters and nothing documents Obsidian folding them |
| Path normalisation port | The normal form is a `PathNormaliser` port; `src/integrations/obsidian-path.ts` supplies Obsidian's `normalizePath`. The parameter is **required, never defaulted** | The normal form is the one thing only Obsidian can answer, and `obsidian.d.ts` documents no behaviour for it, so shipping our own implementation means shipping a prediction inside a security boundary. The port keeps the guess in one replaceable file instead of spread across a module and its parity table. Making it required is deliberate: a caller that defaulted to the NFC fallback beside a vault indexed in another form would get a silently wrong answer instead of a compile error — which is the failure mode this whole exercise exists to prevent. The **policy** — `..`, dotfile, absolute, empty — deliberately stays in core and is never delegated, because Obsidian has no opinion on whether a caller-supplied traversal is acceptable. **Verified**: `nfcNormalise` is confirmed as the default, since a vault probe found the index entirely NFC and writes normalising to it, so the two implementations agree. The probe also found Obsidian does *not* normalise a caller's string on read, which is what makes the required argument load-bearing rather than ceremonial |
| Cursor and omission location | `next_cursor`, `omitted`, `truncated`, and `returned_bytes` live in `meta`, never in `data` | `ContentEnvelope` cannot be constructed without them, so a payload carrying its own account of what was dropped would be a second, weaker record of the same facts. `docs/internal/search.md` and `docs/internal/context-retrieval.md` both showed them in `data`; both are corrected, and `docs/internal/api-contract.md` — which defines the envelope and is what `task contract:check` reads — is the authority |
| `next_cursor` absence | Absent when there is no next page, never `null` | An absent key and an explicit `null` both mean "no more pages", so the null form spends about twenty bytes per response to say nothing. It is also weaker for a client: absent means the value is a real cursor if it is there at all, which is what `meta.next_cursor ?? 'first'` relies on |
| Search provenance blocks | `meta.search` and `meta.scan` are **required** on search responses, in a `SearchMeta` that extends the shared `ContentMeta` | Both alternatives were worse. Adding them to `ContentMeta` would publish a `scan` block for every content response including `GET /v1/note`, where no scan ever runs — and `src/types.ts` records why a field that can never vary is not information. Putting them in `data` would put provenance about the response inside the payload, competing with the results for the byte budget. Extending keeps one envelope while making what is specific to search visible as specific. Required, because the rule that lexical results are never presented as semantic cannot be honoured by a caller who is not told which mode answered |
| Journal operation for a served read | A sixth member, `context_served`, alongside the five write and rejection operations | A served read is not a `request_rejected` (nothing was refused) and above all not a `write_applied`. The journal is the substrate `undo` replays, and an entry there that misdescribes what happened cannot be told apart from a real one afterwards — a reader filtering `write_applied` would be reading retrievals as writes. Widening the enum is additive: a value no existing filter matched, so `task contract:check` passes and no previously-valid response changes |
| Read-journal retention | Separate. Reads, session starts, and refusals: 5,000 entries in memory. Changes: on disk, up to 90 days or 500 MB | Reads vastly outnumber writes, so in one window a read-heavy team pushes out the write entries `undo` depends on. |
| Journal location | A local file outside the vault, one per vault | Undo needs previous content, and plugin data would sync that text to every device. The cost is that history is per device and lost with the machine |
| What is journalled | Session starts, context reads, refusals, and writes. Ordinary reads only move the live session's counters and last note | Logging every read would bury the writes. The request log has the reads |
| Full speed in the background | Off by default, and the switch says that it can use more battery and processor time. The user, 2027-01-01. Electron's option `disable-renderer-backgrounding`, set by the plugin while the server is on | Other plugins run at full speed too, and what that costs depends on the vault. `setBackgroundThrottling(false)` is as fast, but a hidden window goes on drawing. See [research](research/2027-01-01-2011-obsidian-in-the-background.md) |
| Request log | On by default, one line for each request, in files outside the vault, without error messages, bodies, or search words. No agent can read it | A log that starts after a problem does not explain it. Messages can quote notes. See [security.md](security.md#request-log) |
| `context` feature dependencies | **Empty.** The toggle keeps `search:read` as a *scope* | The registry declared `dependencies: ['smart-connections']`, which contradicted `docs/internal/context-retrieval.md` ("context retrieval is **core**… none of which require a third-party plugin") and would have gated a core route behind a plugin absent from the zero-plugin configuration Phase 1 targets. Only the future `similar` expansion needs Smart Connections, and that is gated by the `search` toggle, which does declare it. A scope and a plugin dependency answer different questions, so both survive — only the false dependency was removed |

| Request budget knob names | **`max_results`** on all eight content operations, **`max_response_bytes`** everywhere, **`max_inbound_rows`** on `/v1/note/structure` and `/v1/note/links` only | `max_items` published one wire name for two things: page size, and — on two note routes — the inbound link walk as well, so one budget silently served both. An agent asking for a smaller page abandoned the walk; an agent capping the walk capped the page. One meaning per knob fixes that. `max_response_bytes` is coherence rather than disambiguation: `GET /v1/capabilities` publishes the limit as `max_bytes_per_response`, so the knob carries the same word, and `max_bytes` in a *request* is ambiguous about direction. **Defaults are unchanged** (20, 50, 2000, 50000) except that `max_inbound_rows` and `max_results` on the note routes both now read `max_link_rows_walked`, raised to 50,000 after Phase 2 so larger vaults keep their backlink counts. `BudgetReport`'s `requested_items` / `returned_items` are deliberately **not** renamed — accounting terms, not request knobs. Full reasoning, including the two mistakes this decision made and corrected, is in [budget-knob-names-mapping.md](budget-knob-names-mapping.md) and [phase-1-issues.md](phase-1-issues.md) F12 |
| **Three namespaces share these words, and only one moves** | Request knobs rename; `OmittedItem.reason` and `PublishedLimits` do not | `max_items` and `max_bytes` are also **published response values** in `meta.omitted[].reason` — the kind of limit that bit — while `max_bytes_per_response` and `max_files_per_request` are **published limits** an agent paces against. Renaming either group would have broken every agent reading the contract: the first silently, because enum narrowing is undetectable by the auditor; the second loudly, because `contract:check` caught `max_bytes_per_response` being swept up and reported it as a `removed_field`. So a response can carry `"reason": "max_items"` while the request that caused it asked for `max_results`: **the reason names the kind of limit, the knob names the field the caller sends** |
| The rename happened inside `v1` | No new version namespace | `AGENTS.md` requires one for a rename, because a rename breaks an agent already built against the contract. There is no such agent: `git tag` is empty, `package.json` and `manifest.json` are `0.0.0`, and `versions.json` holds only `0.0.0`, so v1 has never been published and `contract:check`'s baseline is the previous commit rather than a release. The rule protects existing callers, and there are none. Recorded explicitly because the same rename becomes expensive the moment a tag exists, which is the argument for doing it now rather than deferring it to a consumer |
| `equals` became required inside `v1` | No new version namespace; the check had one exception, for one commit | A metadata condition without `equals` was always refused, but the schema did not say so, and agents followed the schema. No working caller can break, and v1 is unpublished, as for the rename above |
| Request-side field removal is **not** detected by `contract:check` | Known gap, recorded rather than closed | The breaking-change check is asymmetric: `removed_field` is walked on the response side only, and the request side checks only for newly **required** fields. So renaming a request parameter is silently permitted, and every rename in this series passed the gate unseen. The one change it *did* catch was the accidental sweep of `max_bytes_per_response` into the request rename — because that one was on the **response** side. The gate has exactly one eye: it protects callers who read the contract, not those who send it. Same class as the gaps already listed in `src/contract/audit.ts`; closing it means walking the request side for removals too, which is a real change to the auditor rather than a one-liner |
| `max_results` and `max_inbound_rows` have no published **ceiling**, and that is deliberate | A default, not a refusal | `max_response_bytes` is bounded by `max_bytes_per_response` and exceeding it is `RESULT_LIMIT_EXCEEDED`. The other two are honoured if a caller asks for more. The inbound walk iterates `metadataCache.resolvedLinks`, **already in memory** — one map lookup per row, no file read — so `max_files_per_request` never governed it, and what bounds it is `request_deadline_ms` and `concurrent_scans`. Refusing a request the server can serve safely, with a "limit exceeded" code, would be a lie about why. `/v1/context` caps its own inbound walk at 200 because *its* walk costs an `mtime` stat per candidate; that number does not transfer, and borrowing it would have been arbitrary. The walk's own default is published as `max_link_rows_walked` so it is not confused with the file-read limit it inherited |
| **This decision was corrected once, and the correction is part of it** | Recorded rather than quietly replaced | The approved names were `max_entries` on `audit` and `max_inbound_rows` on all four note routes. Both were wrong. `max_entries` was a vocabulary distinction, not a semantic one, so `max_results` covers it — one page-size rule beats two. And `max_inbound_rows` was wrong on `/v1/note` and `/v1/note/properties`, which run no walk at all; the field's own description had generalised a two-route behaviour to four, which is the same error it was meant to fix. `/v1/note/properties` consequently had to be split off the schema it shared with `/v1/note/structure`, at the cost of two component names rather than one |

### Addressing and naming

| Decision | Choice | Why |
| --- | --- | --- |
| Vault path addressing | Query parameter, `GET /v1/note?path=` | Unambiguous in Hono, valid in OpenAPI, and no percent-encoding judgement for the client. Multi-segment paths in a path segment are ambiguous in all three |
| Trailing slashes | Never | Inconsistent trailing slashes are a reliable source of unexplained 404s |
| Frontmatter naming | `properties` | Obsidian's own user-facing term, and what the reference project used. Carried forward from the reference as one of its four genuinely good decisions |
| Links and backlinks | One resource, `?direction=out\|in\|both`, default `out` | A link graph has a direction, not two kinds of links. One round trip instead of two, and truncation becomes meaningful when it is one response |
| Unresolved links | Exposed as a first-class field | Broken references are frequently exactly what an agent is looking for, and nearly free to expose |

### Capability

| Decision | Choice | Why |
| --- | --- | --- |
| Capability model | Small always-on core plus N toggleable features, all defaulting to off | Enabling is a deliberate act. The core is sufficient for an agent to discover what exists |
| Semantic search availability | The `search` feature toggle, not core | It requires a third-party integration, and depending on one for a core capability would be fragile. Declared and gated from the first release rather than absent |
| Context endpoint | `POST /v1/context`, core, in the first release | The highest-leverage agent primitive, needs no plugin, and is what makes the API usable rather than merely queryable |
| Search surface | Separate paths: `/v1/search/text\|metadata\|semantic` | Makes the guarantee structural — an agent cannot get lexical results when it asked for semantic, because the URL differs. A `mode` parameter defaulted to the unavailable option and trapped the most common call |
| Backlinks source | `metadataCache.resolvedLinks`, snapshotted before iterating | Obsidian exposes no backlink helper, and the object is live and mutable |
| Metadata cache role | Search index and graph store, never a source of truth for content | `getFileCache` and `cachedRead` are not atomic, so mixing them yields content and structure from different revisions. Note reads parse structure from the bytes they return |
| Third-party internals | Reachable only from `src/integrations/` | Unstable internals quarantined behind typed adapters, so a third-party update is a one-file change and the core stays testable without a runtime |

### Transport and security

| Decision | Choice | Why |
| --- | --- | --- |
| Transport model | Exposure-based, not scheme-based | Cleartext on loopback is acceptable because that traffic cannot be sniffed off-host. A non-loopback listener is not, so it is refused unless TLS is on |
| Non-loopback bind | Refused without TLS, enforced in the transport validator | Convention does not survive contact with a settings UI |
| CORS | Omitted entirely | Agents are not browsers. Absence stops a hostile page reading cross-origin responses even if it obtained a token. The reference shipped `corsOrigin: "*"`, giving that away |
| TLS | Comes with the optional LAN bind, additive. Changed on 2026-12-27, was "before public release" | The plugin listens on loopback only, where TLS protects nothing. No path, schema, or operation changes; the `servers` block gains an entry. The reference's certificate was over-privileged and its certificate download was unauthenticated — none of that carries forward |
| Path policy | `normalizePath`, then reject absolute, `..`, `.obsidian`, and empty | The reference had no path policy at all, and caller strings flowed straight into vault, link, and template APIs |
| Body limits | Strict content type and a real per-route cap | The reference registered a catch-all that buffered any content type up to 256 MiB |
| Error hygiene | No stacks, no raw third-party messages | The reference forwarded raw `e.message` from four plugins while its README claimed otherwise |

### Credentials

| Decision | Choice | Why |
| --- | --- | --- |
| Credential kinds | Two: **role** (published tier `scoped`), created by a person, and **session** (`session`), opened automatically per agent session | A role says what an agent may do; a session says which agent did it. The published tier names stay, so the contract does not move. There is no admin token |
| Vault access | Sessions only. A role credential can open sessions and nothing else | Sessions exist for visibility, and work done without one would belong to nobody |
| Roles | Fixed: `reader`, `writer`, and `lead`. No custom roles, no per-token scope picker | A team needs to separate agents that may write from those that may not. `lead` came on 2026-12-25 and reverses "no `lead` role": all agents of an MCP client share one credential, so with a `writer` a subagent that leaves its session out can change notes. `writer` gained `vault:delete` when deleting shipped, behind its own switch, because undo brings a deleted note back. Reopens when a shipped feature needs a scope neither role should hold |
| Admin token | **None exists** | Once the issuance endpoint was removed, every remaining function of an admin tier was either dead or better served by a role credential. Credential management is a local settings-UI capability, not an API operation — so there is no admin credential to leak, which is a structural property rather than a behavioural rule |
| Rights for subagents | A session opens others with the same rights or fewer, one level deep. A `lead` session changes notes only after the user allows it in Obsidian | One connection serves a whole team, so the rights have to be on the session. It guards against mistakes, not against a hostile agent on the same credential |
| Token issuance | A role credential can open sessions with its own scopes. Nothing can create a role credential over the API | Replaces "no endpoint, ever". That rule stopped an agent minting itself `vault:delete`, and it still cannot: a session never exceeds its role, opens others only with the same rights or fewer, and dies with it. At most 30 live per role credential (provisional), so one agent cannot multiply its read budget. At the cap, a session unused for ten minutes gives way to the new one |
| Default expiry | Role 30 days, with an explicit no-expiry opt-in shown with a warning. Session 1 hour after last use | A leaked non-expiring token is a permanent liability. Counting from last use keeps one long agent run as one identity, and clears crashed ones |
| Credential storage | Only `sha256(token)` persisted, shown once, prefix for display | Plugin data is in the sync path, so nothing sensitive is stored. Revocation is read live, never cached at startup |
| Comparison | `timingSafeEqual` over a hash | Hashing first means a length difference is not observable |
| Attribution | `actor_id` from the credential; `client_id` and `session_id` are untrusted agent hints | If an agent could set `actor_id`, "which agent changed this" would be unanswerable and revocation meaningless |
| Check order | transport → auth → feature gate → scope | Each step's remedy belongs to a different actor. Transport first so a misconfigured client is not sent to fix a 401; feature before scope so an agent is not told to obtain a wider token when the real fix is enabling a toggle |
| Per-agent isolation | `credential_id` is the key every control buckets by, one session per agent | With no credential id there is no unit to divide by, so agents compete for one global limit and the loudest wins |

### Concurrency

| Decision | Choice | Why |
| --- | --- | --- |
| Concurrency target | A team of up to five agents with a lead. **Not a swarm** | Write safety is the same at any size, but a swarm also needs search capacity and leaderless conflict handling, and neither has been shown to work in Obsidian. Reopens on a passing ten-agent load test |
| Conflict resolution | Re-read and retry at most twice, then the lead decides. The API never merges | The API can prove a write is stale; it cannot know which of two edits was meant |
| Adding text | `append_to_section` takes `"any"` instead of a revision. Since 2026-12-25 only writes that can remove or replace text need the revision the agent read | Text that is only added cannot overwrite an edit. In a load run, five agents gave up one line in five on a shared note, and none with `"any"`. The answer holds no revision, because the agent has not seen the note |
| Correcting text | `replace_text` with `expected_count` 1 takes `"any"` too. Since 2026-12-26 a write that can remove or replace text carries the revision the agent read, or the exact text it replaces, which must be in the note exactly once | In the first pilot an agent could not correct its own table row: three conflicts in a row, because others added rows every few seconds. The exact text proves the same as a revision, for the part that changes |
| Write concurrency | Optimistic with expected revisions, not locks | A lock serialises a team behind one file and converts contention into timeouts. An agent can reason about a conflict; it cannot reason about a lock timeout |
| Revision source | Content hash, never the metadata cache | The cache is eventually consistent, so an agent must see its own writes. Read-your-writes failure is a correctness bug |
| Idempotency | Required on every mutation, per-key serialised | Retry after an ambiguous failure must be safe, which is what makes optimistic concurrency practical |
| Multi-file operations | Not atomic. Preflight, journal the intent, report per file, never unqualified success | `vault.process` is per-file and Obsidian offers nothing wider. A commit-marker note would be theatre |
| `replace_text` | Explicit occurrence count, refuses ambiguous matches | The reference implemented it as an unanchored first-occurrence `String.replace` — close to the worst primitive to hand a language model |
| Read cost metric | File reads, not requests | One search touches thousands of files; one health check touches none |
| Rate limiting | Per-credential buckets plus a global circuit breaker | Per-credential alone permits enough agents to burst past the point where the editor stays responsive. The global bucket is the anti-freeze guarantee |
| Rate behaviour | Reject at admission; truncate honestly mid-flight | A partial answer labelled `truncated` with a named omission beats discarding useful work with a 429 |
| Fairness | Fair queue keyed on `credential_id` | First-come-first-served lets the first agent take every slot |
| Search pre-filter | Metadata cache, before any file read | The single highest-value control, and it costs nothing. A query with a path or tag filter can cut 5,000 candidates to a few dozen |
| Result cache | LRU keyed on `(query, filters, budget, vault_revision)` | Agents on one team ask overlapping questions. Whole-revision invalidation is simpler and correct; per-path is not worth it yet |
| Concurrency limits | In core, not per adapter | If limiting were per-adapter a client could escape its budget by switching transports |

### Adapters

| Decision | Choice | Why |
| --- | --- | --- |
| Plugin shape | One plugin, HTTP and MCP adapters | Two plugins would version independently and drift. One plugin makes skew structurally impossible and gives one settings tab, credential store, and journal |
| MCP transport | Same listener, `/mcp`, own enable switch | Network isolation is not needed on loopback, and a second port doubles the surface and the TLS story |
| MCP order | Read-only tools right after Phase 3, write tools after Phase 4 | A real reading team is worth learning from before the write path is built |
| MCP credentials | A role credential, `reader` by default | MCP clients hold credentials in third-party config files. That is the least trusted component in the chain |
| MCP protocol | 2026-07-28, with older clients served too | The current revision. It removed the handshake and the session id, so a connection can no longer identify an agent |
| MCP agent identity | A session id, passed as `session`. The first call without one opens one and names it; `open_session` is for choosing a name, asking to change notes, and opening one for a subagent | The protocol has no sessions, and a connection never separated subagents: measured with Claude Code, a lead and two subagents shared one session id but opened three handles unprompted |
| MCP server SDK | `@modelcontextprotocol/server` 2.x | Built for 2026-07-28 and serves older clients by default. Adds 233 KB to a 734 KB bundle. The 1.x package `@modelcontextprotocol/sdk` is smaller but stops at 2025-11-25, and hand-written protocol code would make header checks, version negotiation, and older clients ours to maintain |
| MCP test client | `@modelcontextprotocol/client`, development only | Tests run through a real client with no socket |
| MCP tool calls | A request to a second in-process instance of the HTTP app | Validation, scopes, features, limits, the journal, and read counts are the same code, not a copy |
| MCP write tools | `change_note` for most edits, `plan_changes` and `apply_changes` for a whole new text or a delete, `undo_changes`. A `reader` is not shown them | Every step sends the conversation again, so one step instead of two saves more than any shorter answer. One tool for each of the 12 operations would cost every agent more context |
| Reading a long note | By character offset, `content_from`, or one section by its heading, `section` | An offset needs a first read to know it. A heading is often known, and a wrong one is answered with the list |
| Seeing and opening notes on screen | Behind the `workspace` switch, off by default | What a person is looking at is private in a way shared notes are not, and opening one moves their typing |
| Semantic search and related notes | One tool, `search_semantic` | Both answer "what is close to this", with the same result |
| Dataview queries | The agent writes the query, in one tool, `query_dataview`. Decided on 2026-12-28 | Everything Dataview can do, models know the language, and the least code. The price is that a query can freeze Obsidian; see [security.md](security.md#dataview-queries). Filling in fields instead would have closed that, but without totals and calculations |
| Too many Dataview queries | They wait on our side, in turn, up to 10 seconds, instead of being refused | Refused agents asked again at once: 34 to 45 calls for a question that takes 8 to 13. See the [audit](research/2026-12-28-1503-dataview-agent-safety-audit.md) |
| Templates | An operation of `change_note` and `plan_changes`, not a tool | `plan_changes` shows the result before anything is written, and undo works |
| Scopes for the new routes | Existing ones | A credential keeps the scopes it was made with, so a new scope would lock out every existing one |
| `read_revision` and `query_audit` as MCP tools | No | `read_note` and `apply_changes` return the revision, and an agent has the `change_id` from its own apply. Reopen the second if agents lose ids |
| Body limit on `/mcp` | `max_change_body_bytes`, 256 KiB | The tool is not known until the body is read. A caller needs a valid role credential first, and the app behind it holds other tools to 16 KiB |
| First MCP client | Claude Code | The only one tested. "Copy MCP client config" writes its JSON `mcpServers` format. Other clients are unchecked |
| stdio MCP | Not supported | A plugin cannot be spawned as a process. Only a sidecar could offer it, and that would reintroduce the version skew we rejected. Recorded as a consequence, not a preference |
| Transports vs capabilities | Two independent axes | A transport is a surface choice, a capability is what the surface can do. Conflating them is the most common mistake in this kind of API |
| Disabled transport or feature | A typed error with a recovery hint, never a 404 | A recoverable condition with a named remedy is not nonexistence |

### Scope and layering

| Decision | Choice | Why |
| --- | --- | --- |
| API scope | General substrate: content, revisions, bounded search, context, safe writes, journal | Not a governance engine. The vault's own validators, relationship graph, ID allocation, and evidence system are a consumer of this API, not part of it |
| Governance schema in the API | **None** | The existing system is read-only, tested, and Git-backed. Duplicating its rules in the plugin would be exactly the second-implementation drift the knowledge document warns about |
| `prepare` seam | Expose a `prepare`-shaped contract so rules can be invoked without Templater in the middle | The write path is the only place revisions, idempotency, and the journal matter. Leaving it to a third-party plugin means the audit trail has a hole where it claims to be strongest |
| Retrieval index | In-plugin SQLite, a rebuildable cache validated on read | Requires zero Obsidian internals, unlike depending on Smart Connections, so it is architecturally cleaner than the alternative. Never a source of truth, because Obsidian will not write to it and sync changes files behind its back |
| Integration probe vault | `../test-vault/` only, permanently disposable, tests only. The live vault is never read or written | Two required probes are write probes — `vault.process` creates a file and attempts a mutation, and the `normalizePath` check needs an NFD-named fixture on disk. Both are safe in a throwaway vault and unacceptable in a knowledge base. The live vault also holds the Templater integration whose `vault.process` behaviour is the only empirical evidence the optimistic write model rests on, so corrupting it would destroy the evidence rather than merely the data. Being careful is not a control, so a probe contract must refuse to run against it |
| Index build | Background, incremental, cancellable, observable | First impressions are formed here. A frozen vault on first run is the worst outcome available |
| Legacy `/legacy` adapter | Not built | Speculative second contract. Deferred until real migration demand exists |

## Provisional

Working defaults, safe to reverse, not load-bearing.

- **Request-scoped in-process mutex as the primary write guard**, with the
  revision precondition inside `vault.process` as the second layer. The
  first covers agent-versus-agent; the second covers a write racing a change
  arriving from sync, which no in-process lock can see.
- **File locks are advisory only.** They surface contended paths and their
  holder so a collision is legible, but the revision check remains the only
  enforcement. A lock that gates correctness would make any lock bug data loss.
- **Single-path locks only, TTL-bounded.** No multi-path locks, therefore no
  deadlock and no ordering rule.
- **Switch behaviour under contention** — reject once with full lock metadata,
  then let the normal re-read-and-retry flow through. No explicit `ignore_lock`
  flag, because re-reading is already the bypass a correct agent performs.

## Provisional and verified

Provisional entries above that a probe has since settled, so they are no longer
expectations. Both were run against `../test-vault/` on Obsidian app **1.13.7**
(installer 1.12.7), recorded in the vault's `e2e-environment.json`; full results
are in [phase-1-tracker.md](phase-1-tracker.md#the-probe-answers).

- **The optimistic write model is sound — VERIFIED, not assumed.** A callback that
  throws from `vault.process` aborts the write: the throw reaches the caller with its
  message intact, the content is byte-identical afterwards, and `mtime` is unchanged, so
  there is no ghost write. `process` also **serialises per file** — two concurrent calls
  with synchronous callbacks ran strictly one after the other — and it hands the callback
  the current bytes, so `revisionOf(data) === expected` is checked against the very read
  the write is based on. The check and the mutation therefore share one atomic block with
  **no window between them**, which is what `AGENTS.md`'s optimistic model requires.
  This closes the largest open risk in the project: it was the one answer that could have
  forced a redesign of Phase 4.
- **`vault.process` callbacks must be synchronous — VERIFIED, and load-bearing.** The
  signature is `(data: string) => string` and the return value reaches the filesystem
  un-awaited. An `async` callback hands a `Promise` to the writer, which fails with a Node
  `TypeError` and leaves the file unchanged. It fails safe, but the error is Node's rather
  than ours, so it would cross the boundary as an unmapped fault. Any adapter that wraps
  this must keep the callback synchronous and hoist every await out of it.
- **Unguarded read-modify-write loses updates — VERIFIED.** Two agents doing
  `vault.read` then `vault.modify` outside `process` both passed their check and the
  second silently clobbered the first. This is the reference project's central defect,
  reproduced on demand, and it is the strongest available justification for mandating
  `process` rather than trusting callers.
- **`PathNormaliser`'s NFC default is confirmed — VERIFIED.** The file index is entirely
  NFC, and writes normalise to it: a name created as `A` + U+030A was stored as U+00C5,
  composed with the combining mark consumed rather than stripped, so it is NFC composition
  and not diacritic folding. U+00A0 is converted to U+0020. Delegating to
  `obsidianNormalise` in the plugin is therefore safe, because the two agree.
- **Obsidian normalises on write but not on read — VERIFIED, and the reason the port
  exists.** `getFileByPath` with a decomposed spelling returns `null` while the composed
  spelling resolves. So a caller can hand this API a path in a form the vault would never
  store, and the boundary normaliser is the only thing preventing a silent miss. This is
  what makes `PathNormaliser` a required argument rather than a defaulted one.
- **`..` is not resolved, and not rejected — VERIFIED.** `Notes/../README.md` returns
  `null` rather than raising, and there is no case folding either. Core's policy rejecting
  `..` is therefore the only thing rejecting it — the vault does not — which keeps the
  traversal check in `src/core/vault/paths.ts` load-bearing rather than redundant.

### Consequences for the write model, recorded now rather than at Phase 4

Found by probing, none of them defects, and all three change how the create path must be
written. They are recorded here because `docs/internal/write-model.md` should be written against
them rather than rediscovering them.

1. **`vault.create` cannot join the atomic block** — it is async and the callback must be
   synchronous. The atomic form is **create an empty file, then `process` it**: `process`
   accepts empty content as valid, so "expected revision is the empty string" is the
   precondition for a file that did not previously exist.
   **Not used:** every change goes through one queue, which keeps our own creates apart, and a crash
   can then not leave an empty note behind.
2. **`vault.create` does not create missing parent folders** — it fails `ENOENT`. Creating
   a note in a new folder needs `createFolder` first, which is a second operation outside
   the atomic block and therefore a state a partial create can be observed in.
3. **Concurrent creates of the same path both succeed** — two `create` calls for one path
   resolved without error, leaving one file holding the second writer's content. There is
   no error to detect and no prior revision to check, so the create path needs its own
   existence guard. The revision precondition cannot help here.

A fourth hazard belongs with them: an **unawaited async call inside a `process` callback
still executes**. A `vault.create` fired inside the callback landed on disk afterwards,
outside the atomic block and unobserved.

## Open

Each with the trigger that closes it.

1. **GitHub organization and repository location.** Closes before the first
   release, not the first commit.
2. **Supported versions of Smart Connections, Templater, and Dataview.** Closed on 2026-12-25: tested with Smart Connections
   4.7.2, and Templater 2.25.0 and 2.27.0, on 2026-12-28 with Dataview 0.5.68, and on 2027-01-02 with Smart Connections
   4.7.4 and Dataview 0.5.70. None promises to keep what we use, so no newest version is promised. Since 2027-01-02 there is an oldest one,
   the oldest that was tested: Smart Connections 4.7.2, Templater 2.25.0, and Dataview 0.5.68. The user asked for it. A version that looks
   different inside is refused with `INTEGRATION_UNAVAILABLE`.
3. **First MCP client compatibility targets.** Closed: Claude Code. See "Adapters" above.
4. **Embedding strategy for semantic search.** Closed on 2026-12-25: the index and the model of the user's own
   Smart Connections plugin. This plugin computes no embeddings and adds no dependency.
5. **Whether `retrieval/` is exposed through the API as-is or behind an
   adapter.** Its role, domain, status, and authority filtering with an
   eligibility boundary maps closely onto context assembly. Closes when the
   first consumer is identified.
6. **Whether file locks ship at all.** Deferred for a team, metadata included,
   because the lead already assigns notes. Closes on observed contention in real
   use. First evidence: in the Phase 5b team run, agents adding to one shared note met 23 conflicts and
   lost nothing. Since 2026-12-25 text can be added [without a conflict](write-model.md#adding-or-correcting-text-without-reading-first), and since 2026-12-26 corrected.
7. **In-app scope escalation.** Whether an agent hitting `PERMISSION_DENIED`
   can raise a modal, or the user mints a wider role by hand. Closes when the
   team's size makes the manual step a bottleneck.
8. **Separate retention for read and write journal entries.** Closed in Phase 4; see "Read-journal
   retention" above.
9. **Whether search is fast enough in the background on older Obsidian.** Closed on 2026-12-27: on 1.13.4, the oldest
   version that can be downloaded, five agents pass over MCP with the window visible and minimized. Searches took 323 ms at
   the 95th percentile while minimized. `task e2e:check` passes there and on 1.13.7, all 186 questions.

## Rejected

Recorded so they are not re-proposed without new information.

| Option | Why rejected |
| --- | --- |
| A database as the source of truth | Obsidian would not write to it, and sync changes files behind its back. Two stores diverge silently |
| A sidecar process | The governance layer is read-only and tested, so there is nothing to gain; and it reintroduces the plugin-versus-sidecar version skew that one-plugin-two-adapters exists to prevent |
| Wrapping or reimplementing the vault's Python governance | Not applicable. Inspection found it read-only in production code, with 149 passing tests. It is a consumer of the API, not a candidate implementation of it |
| An admin token or `credentials:write` scope | An agent holding it could escalate its own privileges. The settings UI is the only way to create a role credential, and no route reaches it |
| Programmatic credential management | Post-MVP and not currently needed. If it returns, the answer is a local transport trust anchor or a pairing code, not a bearer token in the same store |
| A single `/v1/search` with a `mode` parameter | Conflates retrieval strategy with filtering style, and defaulted to the option that is usually unavailable |
| A self-signed HTTPS certificate on loopback | Scheme-based security. Loopback cleartext is acceptable; a LAN listener is not, and that distinction is the real control |
| An MCP plugin as a separate project | Independent versioning guarantees drift between the tool definitions and the endpoints they call |
| Hand-written OpenAPI | A declared-but-absent contract is worse than none. The reference shipped `/openapi.yaml` in `PUBLIC_PATHS` and never implemented it |
| An in-app escalation prompt as the primary mechanism | Adds a pending-approval state machine for a case a manual mint already covers at current scale |

## Principles for closing these

- Record the reasoning, not only the outcome. The next reader cannot ask why.
- A decision that changes the contract needs a schema change in the same change.
  A breaking one needs a new version namespace.
- A decision that adds a runtime dependency needs a row above, because
  `task contract:lint` fails without one.
- A rejected option is re-opened by new information, not by preference.
- An open item states the trigger that closes it, so it cannot be forgotten or
  argued indefinitely.
