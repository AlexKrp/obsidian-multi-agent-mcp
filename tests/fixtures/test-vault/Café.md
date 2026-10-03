---
type: note
tags:
  - fixture
  - unicode
---

# Café

The filename is deliberately NFD: `Cafe` followed by U+0301 COMBINING ACUTE
ACCENT, not the precomposed U+00E9. The heading inside this file is the composed
spelling, so the two differ on purpose.

macOS hands this path back decomposed from a directory listing while Obsidian
indexes it composed, so a caller that reads a name from the filesystem and passes
it through untouched addresses a note that demonstrably exists and still gets
`NOTE_NOT_FOUND`. That is the behaviour the path normalisation work exists to
prevent.

Do not normalise the filename. If a formatter or an editor rewrites it to NFC, this
fixture stops testing anything.
