---
type: fixture
tags:
  - fixture
---

# Test Vault

This vault is disposable. `task e2e:reset` deletes every file here and restores
this seed from `tests/fixtures/test-vault/`.

Nothing in this vault is precious. If a probe wrote something you want to keep,
it belongs in the seed directory in the repository, not here.

## Seed notes

- `Alpha Note.md` — a plain note, the baseline for a read or a search probe.
- `Beta Note.md` — a second note, so a probe can tell "one result" from "all of them".
- `Notes/Nested.md` — a note one folder deep, for path-prefix probes.
- `Café.md` — an NFD-sensitive filename. On macOS the filesystem hands this back
  decomposed while Obsidian indexes it composed, which is what the path
  normalisation work is about. Do not "fix" the spelling in this file.
