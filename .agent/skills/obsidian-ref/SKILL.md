---
name: obsidian-ref
description: Technical references, manifest rules, file formats, Obsidian API behaviour, and UX guidelines for Obsidian. Load when checking API details or API behaviour, manifest requirements, or UI/UX standards.
---

# Obsidian Reference Skill

This skill provides comprehensive technical references and standards for the Obsidian ecosystem.

## Purpose

To provide a central source of truth for API usage, file formats, and design standards.

## Scope

This skill covers:
- `manifest.json` requirements and validation
- Obsidian API details, documented behaviour, and where the type definitions stop
- Obsidian-specific file formats (Markdown, Properties, Canvas)
- UI text conventions and UX patterns
- Mobile and platform compatibility

## Where API information actually comes from

Read this before assuming an API's behaviour is specified. The common failure is
consulting `obsidian.d.ts` for a behavioural question, getting nothing, and
either giving up or inventing an answer.

**1. `node_modules/obsidian/obsidian.d.ts` is authoritative for signatures,
types, and `@since` version floors. It is largely silent on behaviour.**

It is a type declaration file. It reliably answers *does this exist, what is the
signature, what does it return, which version introduced it*. It does not answer
*what does it do to its argument, when does it throw, is the result a copy or a
live object, is it safe to interleave with a write*. Three symbols this project
depends on — `normalizePath`, `prepareSimpleSearch`, and
`metadataCache.resolvedLinks` — carry no `@since` tag at all, so the
`obsidianmd/no-unsupported-api` lint rule skips them and **cannot** tell you to
raise `minAppVersion`. Version-check those by hand.

**2. Behaviour absent from the `.d.ts` must be established deliberately** — from
the plugin guidelines, from a recorded decision in this repository's `docs/internal/`, or
from empirical verification against a real vault.

- The plugin guidelines at `../obsidian-dev/references/plugin-guidelines.md` are
  the only prose source in this skill set that describes observable behaviour.
- `references/obsidian-api-behaviour.md` records the behaviours this project
  actually depends on. Each entry states what the `.d.ts` says — often *silent* —
  tags the evidence, and **cites** the guidelines by relative path rather than
  copying them, because two copies drift.
- `docs/internal/` holds this repository's recorded decisions. They settle what *this
  project decided*, not what Obsidian does.

### When a behaviour is unknown

Do not assume it is specified, and never fill the gap from the signature:

- **Check** `references/obsidian-api-behaviour.md` first.
- **If it is absent there**, grep `obsidian.d.ts` yourself and say which grep you
  ran. Silence is the answer far more often than not.
- **If it is still unknown**, say so. Treat it as a hypothesis and either verify
  it against a real vault or record it in `docs/internal/` as a decision with its
  reasoning.
- **Never silently assume.** An assumed behaviour that turns out wrong is a
  correctness bug wearing the costume of a documented fact.

## Core Rules

- **API authority is split, not singular.** The `.d.ts` owns signatures and
  version floors; behaviour is established separately and deliberately. See
  *Where API information actually comes from* above.
- **Cite, do not copy.** Behaviour entries point at
  `../obsidian-dev/references/plugin-guidelines.md` by relative path. Duplicating
  a source is how the copies drift apart, which is the failure this structure
  exists to prevent.
- **Documented or unverified.** Every behaviour this project depends on is tagged
  as documented or unverified. Never promote an unverified entry to a fact
  without an experiment.
- **Terminology Consistency**: Follow the "properties" and "Markdown" naming conventions strictly.
- **Mobile First**: Consider mobile compatibility for all UI and file-handling features.

## Bundled Resources

Exhaustive and verified against `ls .agent/skills/obsidian-ref/references/`:
every entry below exists on disk, and nothing on disk is missing from this list.

- `references/obsidian-api-behaviour.md`: API behaviour `obsidian.d.ts` does not
  document — `normalizePath`, `Vault.process`, `prepareSimpleSearch`,
  `metadataCache.resolvedLinks`, cache/read atomicity,
  `FileManager.processFrontMatter`, and `Vault.getFileByPath`. **Read this first
  for any behavioural API question.**
- `references/manifest.md`: Detailed rules for `manifest.json`.
- `references/obsidian-file-formats.md`: Specifications for Markdown, Properties, and Canvas.
- `references/ux-copy.md`: UI text conventions and UX best practices.
- `references/mobile.md`: Considerations for mobile compatibility.
- `references/references.md`: External links and primary source locations, plus
  Obsidian's own coverage caveat.
- `references/environment.md`: Theme authoring environment — Node, Sass, and
  stylelint tooling.
- `references/file-conventions.md`: Theme file and folder structure — `theme.css`
  versus `src/scss/` layouts, and what not to commit.
- `references/ref-instructions.md`: How the `.ref` symlink portal and the shared
  `.agents` folder are set up. **Not an API reference** — it is about where
  reference material comes from, not what any API does.

There is no `references/performance.md`. Performance and cost constraints for
this project live in `docs/internal/concurrency.md` and `docs/internal/api-contract.md`.