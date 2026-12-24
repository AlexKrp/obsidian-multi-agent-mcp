# Known issues

The one list of open problems. A fixed one leaves the list; git keeps the history.

**Order of work.** An answer that is wrong without saying so is fixed before new features. A
misleading hint or error is fixed in small batches. An inconvenience waits until someone is in that
code.

**Each fix.** Reproduce it in real Obsidian, watch a test fail, fix the cause once in the shared
code, and add a question to `task e2e:check` when the stand-in could not have shown it.

## Misleading

| What happens | State |
| --- | --- |
| A search in a folder with more than 2,000 notes cannot reach the rest. The answer says it is partial | Tags or a subfolder narrow it. Phase 6 index |
| A search stopped by the read budget suggests waiting 1 or 2 ms, enough for one more read and not for the search | Open. The hint should cover the reads still needed |
| The schema of a property condition does not mark `equals` as required, though a request without it is refused | The description says so. Marking it is a breaking change by our own gate, so it waits for v2 |
| A property whose **name** has an accent stored as a separate character is not found by the other spelling. Values and tags are | Open, unlikely |

## Limits

| What happens | State |
| --- | --- |
| A role revoked on one synced device stays valid on another until the plugin reloads there, and that device's next save can bring it back | Open |
| A vault clearly larger than 2,000 notes can have searches cut off while Obsidian is minimized | Phase 6 index |
| Ten agents failed the load test in Phase 2, not repeated since. Five is the supported size | Not planned |
| `search_metadata` has no folder filter, and no search says how many notes matched in total | Open |
| An agent cannot end its own session. It times out, or the user ends it | Open |
| Versions older than 1.15.1 have no load test | [Open decision 9](open-decisions.md), Phase 7 |

## Obsidian versions

Checked on 2026-12-24 against the [Obsidian changelog](https://obsidian.md/changelog/), from our
oldest supported version, 1.13.0, to the newest, 1.16.2. Nothing found there breaks this plugin. The
release pages were read from 1.14.4 on. Before that only the plugin API changelog was, and it says
nothing about 1.13.2, 1.13.3, 1.14.2 and 1.14.3. `task e2e:check` and the five-agent load
test pass on 1.15.1 and 1.16.2.

| Version | Change | For us |
| --- | --- | --- |
| 1.15.0 | Obsidian's own search ignores accents on Latin and Greek letters | Ours now does the same, on every version |
| 1.15.1 | Timers run on time in minimized windows | Keep the `MessageChannel` pause while older versions are supported |
| 1.16.1 | Settings are rebuilt every time a tab opens | Keep clearing a shown token ourselves, for the same reason |
