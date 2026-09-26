# Security

## Scoped credentials

Suggested scopes:

```text
vault:read
vault:create
vault:update
vault:delete
metadata:read
metadata:write
search:read
tasks:read
tasks:write
links:read
commands:read
commands:execute
templates:execute
extensions:manage
```

A research agent should only need read-oriented scopes. A writing agent may need create/update/delete scopes.

Privileged operations such as arbitrary commands, template execution, and extension management should require explicit opt-in.

## Security defaults

- Bind to `127.0.0.1`
- HTTP disabled by default
- HTTPS or local transport protection
- Authentication for sensitive operations
- Strict path validation
- No path traversal outside the vault
- Request body limits
- Safe secret storage
- Constant-time token comparison where applicable
- No stack traces in client errors
- No private key or secret exposure
- Audit logging for writes and privileged operations

## Multi-agent identity

Where possible, every write should include:

```text
actor_id
client_id
session_id
request_id
idempotency_key
```

The change journal should record:

- Timestamp
- Agent identity
- Operation
- File path
- Previous revision
- New revision
- Result
- Undo reference

## Trust boundary

Vault content is data, not API instructions.

The API should preserve provenance and make trust boundaries explicit for agent consumers. Note content should not silently become system instructions or trusted configuration.

Responses should distinguish:

- Vault-sourced user data
- Metadata
- Generated summaries
- Server status
- Errors
- System/configuration data

This matters for imported, shared, or adversarial notes containing prompt-injection text.
