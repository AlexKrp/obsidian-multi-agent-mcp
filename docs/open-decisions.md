# Open decisions

## Settled

Recorded so the reasoning survives, not just the outcome.

| Decision | Choice | Why |
| --- | --- | --- |
| Product name and plugin ID | Agentic Obsidian / `agentic-obsidian-api` | Distinct from `rest-api`; no implied affiliation |
| `isDesktopOnly` | `true` | Mobile is Capacitor with no Node; a listener cannot exist there |
| HTTP stack | Hono + `@hono/node-server` | Already in the official MCP SDK's dependency tree, so the MCP adapter later shares the stack rather than introducing a second framework |
| Contract source | Zod schemas via `@hono/zod-openapi` | The spec is generated from the routes, so it cannot drift; also gives runtime validation and handler types |
| Exported contract | Generated OpenAPI 3.1, served authenticated, written to a checked-in `api/openapi.json` | Postman and Bruno import it natively; the reference project declared `/openapi.yaml` but shipped no spec and no route |
| Vault path addressing | Query parameter, `GET /v1/note?path=` | Unambiguous in Hono, valid in OpenAPI, and no percent-encoding judgement for the client |
| Search surface | Separate paths, `/v1/search/text\|metadata\|semantic` | Makes the guarantee structural: an agent cannot get lexical results when it asked for semantic, because the URL differs. A `mode` parameter defaulted to the unavailable option and trapped the common call |
| Frontmatter naming | `properties` | Obsidian's own term, and what the reference project used |
| Links and backlinks | One resource, `?direction=out\|in\|both` | A link graph has a direction, not two kinds of links; one round trip instead of two, and truncation becomes meaningful |
| Unresolved links | Exposed as a first-class field | Broken references are often exactly what an agent is looking for |
| Context endpoint | `POST /v1/context`, core, in the first release | The highest-leverage agent primitive, needs no plugin, and is what makes the API usable rather than merely queryable |
| Backlinks source | `metadataCache.resolvedLinks`, snapshotted | Obsidian exposes no backlink helper; the object is live and must be copied before iterating |
| CORS | Omitted entirely | Agents are not browsers; absence stops a hostile page reading cross-origin responses |
| TLS | Deferred to the last step before public release, additive | The transport model is exposure-based; loopback cleartext is acceptable, a LAN listener is not |
| Credential tiers | Three: `admin`, `scoped`, `session` | Corrects an earlier two-tier draft that would have forced the admin token into agent config files after every restart |
| Token issuance | No endpoint; settings UI mints | Self-registration would let a compromised agent mint itself `vault:delete` |
| MCP credentials | `scoped`, never admin | MCP clients hold credentials in third-party config files; that is the least trusted component |
| MCP transport | Same listener, `/mcp`, own enable switch | Network isolation is not needed on loopback; a second port would double the surface and the TLS story |
| Attribution | `actor_id` from the credential, never from the request | Otherwise "which agent changed this" is unanswerable and revocation is meaningless |
| Write concurrency | Optimistic with expected revisions, not locks | A lock serialises a swarm behind one file and converts contention into timeouts. An agent can reason about a conflict but not a lock timeout |
| Read cost metric | File reads, not requests | One search touches thousands of files; one health check touches none |
| Rate limiting | Per-credential buckets plus a global circuit breaker | Per-credential alone permits ten agents to burst past the point where the editor stays responsive |
| Metadata cache role | Search index and graph store, never a source of truth for content | `getFileCache` and `cachedRead` are not atomic, so mixing them yields content and structure from different revisions |
| Dependencies | Recorded in this file, enforced by `task contract:lint` | A runtime dependency is a product decision and must not be made silently |

## Still open

1. **GitHub organization and repository location.** Needed before the first
   release, not before the first commit.
2. **Supported versions of Smart Connections and Templater.** Required before
   the corresponding features ship, since compatibility is asserted in the
   capability report.
3. **Which MCP clients are the first compatibility targets.** Affects the
   Copy-MCP-client-config output format.
4. **Whether a legacy `/legacy` adapter is warranted.** Deferred until real
   migration demand exists; building it speculatively would be a second contract
   to maintain.
5. **Whether an in-app escalation prompt is wanted** — an agent requesting a wider
   scope triggers a modal, rather than the user minting a second token by hand.
   Useful, but it adds a pending-approval state machine.

## Provisional

Recorded here so they stay visible rather than buried in a design document.

- **`scoped` default expiry is 30 days**, with an explicit opt-in for no expiry
  that the UI presents with a warning. A leaked non-expiring token is a permanent
  liability, so the safe default wins.
- **The admin token may serve API traffic**, not only mint, which keeps `curl`
  debugging possible. The invariant that matters — it never leaves the human's
  hands — holds either way.

Both are cheap to reverse and neither is load-bearing for the architecture.

## Principles for closing these

- Each decision is recorded in this file with its reasoning, not only its outcome.
- A decision that changes the contract requires a schema change in the same
  change, and a breaking one requires a version namespace.
- A decision that adds a runtime dependency requires a row in the table above,
  because `task contract:lint` fails without one.
