# Knowledge API needs

## Status and scope

This document summarizes the API contracts required to expose the Obsidian knowledge-governance system to agents over HTTP and MCP.

It complements [api-contract.md](api-contract.md), which defines the shared HTTP/MCP response envelope and the general vault API. This document defines the knowledge-governance capabilities that must be added to the common application layer.

The API must be provider-neutral. Obsidian, Templater, Smart Connections, and Git are adapters or storage/integration dependencies, not the contract itself.

## Design principles

1. **One core application layer** — HTTP, MCP, and future CLI/SDK adapters call the same services.
2. **Contracts before UI** — agents discover required inputs and validate them without opening an interactive picker.
3. **Prepare before write** — every write has a side-effect-free preparation phase.
4. **No hidden prompts** — API calls never invoke `suggester()` or `prompt()`.
5. **Stable IDs, not paths, are identity** — paths are destinations; `knowledge_id` is the logical identity.
6. **Exact revisions** — every retrieval, dependency review, and publication record identifies the exact committed revision.
7. **No authority by search rank** — status, authority, eligibility, and approval determine governance.
8. **Least privilege** — authorization and scope filtering happen before content is returned or indexed.
9. **No unrestricted file execution** — do not expose arbitrary paths, templates, JavaScript, or shell commands as public API operations.
10. **Bounded responses** — content, candidates, and event payloads have explicit limits and truncation metadata.

## Knowledge model exposed by the API

The API must understand the existing vault contract:

```text
01-Projects/{project}/                 project-scoped knowledge
03-Resources/Knowledge/                cross-project knowledge
_templates/                            one template root
_system/Knowledge-Governance/          schemas, registries, validators, evidence
```

Canonical cross-project routes are:

```text
03-Resources/Knowledge/standards/{domain}/
03-Resources/Knowledge/patterns/{domain}/
03-Resources/Knowledge/policies/{domain}/
03-Resources/Knowledge/playbooks/{domain}/
03-Resources/Knowledge/research/
03-Resources/Knowledge/ai-sdlc/rules/
03-Resources/Knowledge/vendors/
03-Resources/Knowledge/glossary/
03-Resources/Knowledge/references/
```

`03-Resources-old/` is legacy content and is not implicitly part of the governed knowledge root.

## Contract surface

### 1. Template discovery and preparation — highest priority

Recommended operations:

```text
GET  /v1/templates
GET  /v1/templates/{template_id}/contract
POST /v1/templates/{template_id}/prepare
POST /v1/templates/{template_id}/create
```

The template contract must be generated from the existing route, type, schema, and registry sources. It must not maintain a second hand-written parameter list.

A contract response must include:

- `template_id`, `template_version`, and `schema_version`;
- supported scopes;
- route parameters and their conditions;
- required, optional, and conditionally required properties;
- defaults and controlled values;
- destination and filename rules;
- server-controlled fields;
- relationship fields;
- body/evidence requirements;
- side effects;
- approval and publication rules;
- supported historical template versions.

Example shape:

```json
{
  "template_id": "standard",
  "template_version": "1.0.0",
  "schema_version": 1,
  "supported_scopes": ["cross-project"],
  "inputs": {
    "route_parameters": {},
    "properties": {
      "title": {"required": true, "type": "string"},
      "domain": {"required": true, "registry": "domains.yml"}
    }
  },
  "defaults": {
    "status": "draft",
    "authority": "supporting",
    "owner_role": "tech-lead"
  },
  "destination": {
    "pattern": "03-Resources/Knowledge/standards/{domain}/",
    "filename": "{slug}.md"
  },
  "server_controlled": ["id", "status", "authority", "schema_version", "template_version"],
  "side_effects": ["reserves stable ID", "creates note without overwrite"]
}
```

`prepare` must:

- validate all inputs without prompting;
- resolve route parameters and destination;
- perform duplicate, ID, and path preflight checks;
- return normalized metadata and the proposed path;
- return structured validation errors;
- perform no writes and allocate no permanent IDs.

`create` must:

- require a prepared payload or preparation token;
- reject stale preparation results;
- use a no-overwrite write;
- never promote a note to canonical authority;
- return the created stable ID and path;
- release temporary reservations on handled failure.

### 2. Note validation

Recommended operations:

```text
POST /v1/validation/note
POST /v1/validation/snapshot
```

This wraps the existing validator and returns structured diagnostics:

```json
{
  "valid": false,
  "errors": [
    {
      "code": "MISSING_REQUIRED_PROPERTY",
      "path": "01-Projects/payments/_project.md",
      "field": "depends_on",
      "severity": "error",
      "message": "Required relationship is missing",
      "fix": "Add an explicit wikilink"
    }
  ]
}
```

The contract must distinguish:

- schema errors;
- registry errors;
- relationship errors;
- duplicate stable IDs;
- publication errors;
- configuration errors.

Raw Python exceptions and stack traces must not cross the API boundary.

### 3. Relationship resolution and impact

Recommended operations:

```text
POST /v1/relationships/resolve
POST /v1/relationships/impact
```

Relationship semantics:

| Field | Meaning |
| --- | --- |
| `related` | Nonbinding context or association |
| `depends_on` | Explicit consumption or prerequisite |
| `supersedes` | Succession or replacement |
| `superseded_by` | Reverse succession relationship |
| `contracts` | Producer/consumer interface agreement |
| `exception_to` | Explicit, bounded project exception to a shared rule |

Relationship resolution must return stable IDs and report:

- missing targets;
- ambiguous targets;
- invalid scope/project combinations;
- nonreciprocal supersession;
- dependency or supersession cycles;
- invalid exception targets.

Impact must return:

- changed shared knowledge ID;
- changed exact revision;
- consumer stable ID;
- consumer path;
- dependency depth;
- reason.

A shared-note change creates review work; it must never silently rewrite consumers.

### 4. Project and promotion workflows

Recommended operations:

```text
POST /v1/projects/prepare
POST /v1/projects/create
POST /v1/promotion/prepare
POST /v1/promotion/create
```

Project preparation must support explicit `depends_on` input and validate targets before creating the project directory.

Promotion must:

- require a committed, valid project-scoped source;
- leave the source unchanged;
- create a separate shared draft;
- assign a new shared stable ID;
- reject source/shared ID equality;
- check duplicate title and content candidates;
- record the exact source revision;
- add a resolvable source `related` edge;
- keep the result `draft` and `supporting` until publication approval.

The API must expose promotion preparation separately from publication. A draft shared note is not governing knowledge.

### 5. Revision and evidence contracts

Recommended operations:

```text
POST /v1/evidence/resolve-revision
POST /v1/evidence/revision-validated
POST /v1/evidence/published
POST /v1/evidence/dependency-review-requested
POST /v1/evidence/dependency-review-acknowledged
```

Knowledge references must contain:

```json
{
  "knowledge_id": "shared-standard-api-security",
  "provider": "obsidian",
  "provider_revision": "<full Git blob OID>",
  "commit_id": "<full Git commit OID>",
  "path_at_revision": "03-Resources/Knowledge/standards/security/api-security.md"
}
```

The server resolves these values. Clients must not fabricate revision identity or correlation IDs.

The API must preserve the three separate evidence levels:

```text
retrieved
referenced
verified applied
```

A retrieval event is not a citation, and a citation is not proof of application.

### 6. Exception validation

Recommended operations:

```text
GET  /v1/exceptions/policy
POST /v1/exceptions/validate
```

An exception must:

- originate from an accepted, project-scoped ADR;
- target a unique active canonical cross-project standard or policy;
- include effective and review dates;
- use `exception_to`, never `supersedes`, to express the exception;
- pass the configured non-waivable policy;
- require trusted publication approval for the exact commit.

The API must not treat `owner_role`, note text, or a client-provided approval field as approval evidence.

### 7. Role-aware retrieval — P2

Recommended operations:

```text
POST /v1/retrieval/query
GET  /v1/retrieval/candidates/{knowledge_id}
```

The retrieval service must apply filters before returning content or candidates:

```text
project
role
domain
scope
status
authority
sensitivity/access entitlement
effective revision
```

Retrieval flow:

```text
task/issue
  -> project home
  -> role and domain context
  -> structured property filters
  -> current canonical/accepted knowledge
  -> explicit links and backlinks
  -> semantic discovery only for unresolved terms
  -> bounded context set
```

Retrieval must:

- exclude unauthorized notes before search and after candidate selection;
- reject stale index results;
- exclude draft, proposed, deprecated, and archived material from governing context;
- capture the exact returned revision;
- emit retrieval request, completion, and denial events;
- never treat semantic similarity as an asserted relationship;
- never recursively ingest the entire vault.

P2 retrieval does not require template creation. It does require a governed corpus and an authorized retrieval boundary.

## Common API behavior

### Response envelope

Use the existing envelope from [api-contract.md](api-contract.md):

```json
{
  "ok": true,
  "data": {},
  "meta": {
    "request_id": "req_123",
    "api_version": "v1",
    "warnings": []
  }
}
```

Errors must use stable codes and structured recovery actions. Knowledge-specific codes should include concepts such as:

```text
TEMPLATE_NOT_FOUND
TEMPLATE_INPUT_INVALID
PREPARATION_EXPIRED
DUPLICATE_CANDIDATE
TARGET_COLLISION
KNOWLEDGE_NOT_FOUND
REVISION_NOT_FOUND
AMBIGUOUS_RELATIONSHIP
EXCEPTION_NOT_ELIGIBLE
PUBLICATION_APPROVAL_REQUIRED
RETRIEVAL_NOT_AUTHORIZED
```

### Limits

Every content-bearing operation must declare:

- maximum items;
- maximum bytes;
- truncation state;
- next cursor when applicable;
- index freshness and revision information.

Candidate lists should return IDs, revisions, status, authority, and scores—not full note bodies.

### Concurrency and idempotency

- Reads should support exact revision or `If-Match`-style revision checks.
- Writes must reject stale preparation results.
- Creation and promotion must be idempotent or return a conflict.
- Concurrent writes must never silently overwrite a note.
- Every event-producing operation must have an idempotency key.

## Security and trust boundaries

- Authenticate and authorize before filesystem access, search, or indexing.
- Keep tenant and organization identity separate from note metadata.
- Treat `sensitivity` as classification, not access control.
- Never expose unrestricted filesystem reads.
- Never expose arbitrary template or JavaScript execution.
- Never accept arbitrary shell commands.
- Never return private query text or full note bodies in event payloads.
- Publication approval must come from a trusted review service bound to an exact commit.
- Provider adapters must not create a second writable source of truth.

## Implementation order

### Phase A — Contract foundation

1. Template list and contract discovery.
2. Noninteractive template preparation.
3. Note and snapshot validation.
4. Relationship resolution and impact.

### Phase B — Governed writes

5. Project creation/preparation.
6. Shared promotion preparation/creation.
7. Publication transition validation.
8. Exception validation.

### Phase C — Evidence

9. Exact revision resolution.
10. Validation/publication events.
11. Dependency review request/acknowledgment events.

### Phase D — P2 retrieval

12. Authorization and scope filtering.
13. Role/domain/status/authority filtering.
14. Exact revision capture at retrieval time.
15. Retrieval request/completion/denial events.
16. Stale-index, denied-result, and no-whole-vault-ingestion tests.

### Phase E — Agent adapters

17. MCP wrappers over the same core services.
18. AI launcher using explicit prepared payloads.
19. Live Obsidian/Templater smoke tests.
20. Contract tests shared by HTTP, MCP, and CLI adapters.

## Explicit non-goals

The knowledge API must not initially provide:

- unrestricted file CRUD;
- arbitrary template execution;
- arbitrary JavaScript or shell execution;
- semantic-only governance decisions;
- authority inferred from search rank;
- client-fabricated revision or approval evidence;
- provider-specific business logic in HTTP or MCP adapters;
- cross-provider writable synchronization.

## Source-of-truth mapping

**The paths in this table are not in this repository.** They are the knowledge-governance
system's own files — `config/`, `validators/`, `evidence/`, `templater/`, `scripts/` — living
in the vault that system runs in. They are named here to say *what the API must wrap*, not to
point at code in `agentic-obsidian-api`, and several have never existed under this repository's
root at all.

`task docs:check` resolves backticked `src/`, `scripts/`, and `.githooks/` paths against this
repository, so it would report every one of them as missing. It is told this table is external
rather than being taught to skip a prefix, because the rule a reader needs is "these names
belong to another tree", and a prefix exemption would hide the same confusion in a document that
*is* about this repository.

| API capability | Existing source |
| --- | --- |
| Template contract | `config/template-routes.yml`, `config/note-types.yml`, `schemas/` |
| Controlled values | `config/domains.yml`, `config/roles.yml`, `config/statuses.yml`, `config/tags.yml` |
| Note validation | `validators/validate-vault.py` |
| Relationship graph | `validators/relationship_graph.py` |
| Publication rules | `validators/publication_gate.py`, `config/publication-policy.yml` |
| Project creation | `scripts/init-project.py` |
| Shared promotion | `scripts/promote-shared.py` |
| Revision identity | `evidence/revision.py` |
| Evidence events | `evidence/producer.py`, `evidence/schemas/` |
| Templater implementation | `templater/` and `_templates/` |
| Architecture source | `00-Inbox/Cross-Project-Knowledge-Architecture-Upgrade.md` |

The API layer should wrap these sources rather than copy their rules.
