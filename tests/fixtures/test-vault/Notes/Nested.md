---
type: note
tags:
  - fixture
---

# Nested

One folder deep, for path-prefix probes. A prefix filter that returns this note for
`Notes` but also returns it for `Note` is matching on a string prefix rather than
on a path segment, which is a real bug this fixture exists to catch.
