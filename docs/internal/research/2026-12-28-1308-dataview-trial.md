# The Dataview trial in a real Obsidian

**Question:** do the facts under part 2 of the [plan](../plans/2026-12-28-1129-optional-tools-and-dataview.md) hold in Dataview
0.5.68, the version people get? This is its task D-1. What Dataview is: [research](2026-12-28-0951-dataview.md).

**Answer:** mostly. A query over the whole vault freezes Obsidian for longer than 100 ms, and the same query on a tenth of the
vault almost never does. The index follows a write in under 30 ms for the agent, except in very long notes, where it takes 0.3
to 3 seconds. Every kind of note gets into the index. A task's line can be rebuilt exactly if it is one line with normal
spacing. `csv(` really sends a request. Five things differ from the plan or the research, see
[below](#what-differs-from-the-plan-or-the-research).

Measured on 2026-12-28 in the isolated Obsidian 1.16.2 (installer 1.12.7), on an Intel Core i7-9750H from AC power, with this
plugin 0.3.2 as built from `main`, window visible unless stated. The disposable vault only.

## 1. How long does Obsidian stand still?

2,000 generated notes of the load test plus 5 seed notes. Each generated note got three inline fields and five tasks, one of
them nested, with two fields per task: **10,000 tasks, 20,000 task fields, 6,000 inline fields** (16,010 note fields with the
properties). A tenth is `FROM #group0 OR #group1`, 200 notes with 1,000 tasks. Each query ran after 5 fresh starts of Dataview,
4 times each: 5 first runs and 15 later ones. The whole query is one block, so its time is the freeze. Milliseconds, middle /
slowest.

| Query | First run | Later runs | Runs over 100 ms |
| --- | --- | --- | --- |
| `TASK`, whole vault | 176 / 182 | 129 / 139 | 20 of 20 |
| `TASK`, a tenth | 24 / 34 | 16 / 18 | 0 |
| `TABLE file.name`, whole vault | 62 / 66 | 52 / 58 | 0 |
| `TABLE file.name`, a tenth | 14 / 15 | 8 / 10 | 0 |
| `TABLE length(rows), sum(rows.Rating) GROUP BY Owner`, whole vault | 81 / 175 | 70 / 77 | 1 of 20 |
| The same, a tenth | 15 / 17 | 9 / 11 | 0 |
| `TASK WHERE !completed AND due AND due <= date(...)`, whole vault | 384 / 441 | 325 / 383 | 20 of 20 |
| The same, a quarter of the vault | 124 / 148 | 101 / 106 | 12 of 20 |
| The same, a tenth | 67 / 139 | 46 / 48 | 1 of 20 |
| The same with `SORT due` and `LIMIT 51`, a tenth | 65 / 69 | 48 / 51 | 0 |
| `TABLE Due, Rating WHERE ... SORT Due`, whole vault | 129 / 184 | 105 / 117 | 18 of 20 |
| The same, a tenth | 24 / 26 | 15 / 19 | 0 |

- **`WHERE` costs more than reading the tasks.** An agent will nearly always write one, so its rows count most.
- **An added `\nLIMIT 51` saves nothing.** `TASK` over the whole vault: 186 / 197 first and 128 / 139 later. Same for the other
  two and for a tenth. Dataview collects and copies everything before it cuts.
- **Our own part is small.** Four fields for the first 50 tasks: under 1 ms after a cut query, at most 3.2 ms from an uncut one
  of 10,000. All 10,000 tasks: at most 8.3 ms.
- **The number of tasks counts, not only of notes.** Without tasks and fields, the same 2,000 notes took 20 to 47 ms in all
  three queries. One single note with 3,000 tasks: 28 to 36 ms, and 103 to 133 ms with the `WHERE`.
- Raw JSON of the answer for one note with 100 tasks: 12.4 MB. The plan says 9 MB for its example.

## 2. How far is the index behind after a write?

`change_note` over REST added one task line each time. Once per millisecond the renderer compared `index.pages.get(path).mtime`
with the time of the write. "Event" counts from Obsidian's own signal that the file changed, "answer" from when the agent had
its answer. Milliseconds: middle, 95th percentile, slowest.

| Case | Writes | From the event | From the answer |
| --- | --- | --- | --- |
| One writer, waits for the index each time | 50 | 7, 10, 17 | 5, 7, 15 |
| One writer, one write after another | 50 | 7, 11, 13 | 5, 9, 10 |
| Five writers at once, each its own note | 250 | 8, 14, **110** | 5, 11, 14 |
| Five writers at once, one shared note | 250 | 14, 22, 27 | 11, 19, **24** |
| New notes | 20 | 6, 7, 7 | 4, 5, 5 |
| One writer, window minimized | 50 | 7, 10, 11 | 4, 8, 9 |
| A note with 3,000 tasks | 10 | 330, 398, 398 | 328, 393, 393 |
| A note of 1 MB | 10 | 371, 533, 533 | 369, 531, 531 |
| A note of 3 MB | 10 | 1,167, 1,224, 1,224 | 1,165, 1,222, 1,222 |
| A note of 8 MB | 10 | 2,976, 3,121, 3,121 | 2,974, 3,119, 3,119 |

No write was refused. When the time was new, the new text was there too: after write *n* the page held exactly *n* new lines, 50
times.

## 3. Do the times agree when nothing happens?

Yes, for all 2,025 notes, also after Dataview was switched off and on. They agreed again within 5 seconds, the first time we
looked, after each of these: the time changed but not the text, the same text written again, the time set back, a line added by
another program, `vault.process` without a change, a note renamed, a note deleted. No page of a deleted note stayed.

**`mtime` in the index is a Luxon `DateTime`, not a number.** `===` against `stat.mtime` is always false. Compare with
`mtime.toMillis()`.

## 4. Is a note never indexed?

None of 16 kinds was left out. Within 0.1 s: empty, only a line break, only spaces, only properties, broken YAML, YAML with a
tab, YAML never closed, a key twice, properties that are a list, not UTF-8, null bytes. A name in `.MD` too, looked at after 5
s. With broken YAML the fields are empty and the tasks are there. Long notes: 1 MB after 0.5 s, 3 MB after 1.3 s, 8 MB after 3.3
s, 3,000 tasks after 0.3 s.

While Obsidian itself took in the long notes it stood still for up to 123 ms (1 MB), 335 ms (3 MB), and 845 ms (8 MB). How much
of that is Dataview was not separated.

## 5. Is a task's line exact?

The line is `${symbol} [${status}] ${text}`. `symbol` already holds the dot or bracket of a number, `status` the one character.
45 cases, each sent to this plugin as `find` of `replace_text` with `expected_count: 1`, then the file on disk was compared. A
match was always the right line, and a refusal never changed the file.

| Matches | Does not match |
| --- | --- |
| `-`, `*`, `+`, `1.`, `2.`, `10.`, `1)` | **Several lines with an indent**: `text` has the line breaks but not the indent. Also with a paragraph or code block inside |
| Nested with spaces or tab, in a plain item, in a callout, two deep | Two spaces or a tab after `]`, two spaces after `-`: the extra ones are lost |
| `[/]`, `[-]`, `[X]`, `[x]` | The same line twice in the note, also when one is nested |
| Inline fields in `[]` and `()`, tags, links, emoji dates, block id, code, HTML | `- [ ] Call` when `- [ ] Call the printer` is there too: it occurs twice |
| Windows line endings, a byte order mark, no line break at the end | An empty task beside another task |
| Several lines **without** an indent, also with Windows line endings, and in a quote | |
| Spaces at the end (they stay in the note), an accent in two characters | |

For every task of several lines, the first line alone, up to the first line break of `text`, matched. So sending only that line
is exact in more cases than sending the whole task.

Other fields: `line` counts from 0 and was right in all 45. `lineCount` is over 1 for several lines. `header` equals `section`:
a link of type `header` with the heading in `subpath`, or of type `file` without `subpath` when no heading is above. **The
heading is changed**: `A: b #c [[Beta Note|link]] **bold**` comes back as `A b c Beta Note link bold`.

## 6. What does `csv(` really do?

The listener ran on 127.0.0.1 on this computer.

| Query source | What happened |
| --- | --- |
| `csv("http://127.0.0.1:<port>/x")` | **No request.** Success with no rows |
| `csv("http://127.0.0.1:<port>/x.csv")`, and `.../cors.CSV` | One GET request arrived. Success with no rows |
| `csv("http://127.0.0.1:<port>/x?note=text-of-a-note&.csv")` | **One GET request with the whole address.** Asked again: none, it is kept for 5 minutes |
| `"Nowhere" or csv("http://.../in-an-or.csv")` | Request sent |
| `"Shapes" and csv("...")`, `-csv("...")` | No request |
| `csv(".obsidian/app.json")` | **No contents.** Success with no rows |
| `csv(".obsidian/app.json#.csv")`, `...?.csv` | `Failed to load data from path '...'.` |
| `csv(".obsidian/d1-trial.csv")`, a file made for this | **Its contents came back** |
| A file of ours outside the vault, by `../` and by full path | Failed. Obsidian: the path "is outside the vault" |
| The same by `file://` | Failed: `TypeError: Failed to fetch` |

The reason is one line in Dataview: only a path that ends in `.csv`, in any letter case, is loaded as CSV. The request is sent
with `no-cors`, so Dataview cannot read the answer. It sends, and gets nothing back.

## For the port and its test double

`index.initialized` is `true`, `index.revision` a number that goes up, `version.current` is `"0.5.68"`, `index.pages` a `Map`.
All answers below with `{ forceId: true }`. Every answer has `successful`, and `value` or `error`.

| Query | `value` |
| --- | --- |
| `TABLE a, b` | `{ type: "table", headers: ["File", "a", "b"], values: [[Link, ...]], idMeaning: { type: "path" } }` |
| `TABLE WITHOUT ID a` | The same as `TABLE a`. Without `forceId`, the first header and value are missing |
| `TABLE x ... GROUP BY status` | `headers[0]` is `"status"`, not "Group". `idMeaning: { type: "group", name: "status", on: { type: "path" } }` |
| `LIST` | `{ type: "list", values: [Link], primaryMeaning: { type: "path" } }` |
| `LIST x`, also with `WITHOUT ID` | `values: [{ $widget: "dataview:list-pair", key: Link, value }]` |
| `LIST ... GROUP BY status` | `values: ["active", "done"]`, `primaryMeaning.type` is `"group"`. `LIST x` gives pairs with that `key` |
| `TASK` | `{ type: "task", values: [task] }`, flat, each match once, nested ones too. No `primaryMeaning` |
| `TASK ... GROUP BY` | `values: [{ key, rows: [task] }]`. Grouped twice: `rows` holds groups again |
| Nothing found | Success with `values: []`, headers still there |
| `CALENDAR day` | `{ type: "calendar", values: [{ date, link }] }` |

| Value | Shape |
| --- | --- |
| Link | Class `Link`: `path`, `display`, `subpath`, `embed`, `type` (`file`, `header`, `block`). `subpath` has no `#` or `^` |
| Date | Luxon `DateTime` (`api.luxon.DateTime`), local time zone. A date alone is midnight, so it looks like one written with `00:00` |
| Duration | Luxon `Duration`. `3 days` is `P3D`, `1 hour 30 minutes` is `PT1H30M` |
| `elink(...)` | `{ $widget: "dataview:external-link", url, display }` |
| A bare address, `[text](address)`, or HTML in an inline field | Plain text |
| A function | A JavaScript function |

A task is a plain object with `symbol`, `link`, `section`, `text`, `tags`, `line`, `lineCount`, `list`, `outlinks`, `path`,
`children`, `task`, `annotated`, `position`, `subtasks`, `real`, `header`, `status`, `checked`, `completed`, `fullyCompleted`,
its own fields, `parent` when nested, and then every field of its note. **A task without `due` therefore has the `due` of its
note**, seen with `Due::` in the note.

Errors, exactly:

```text
Error: 
-- PARSING FAILED --------------------------------------------------

> 1 | TABEL status
    | ^

Expected one of the following: 

Not a comment, TABLE or LIST or TASK or CALENDAR, whitespace
```

```text
Every row during operation 'where' failed with an error; first 2:

                - No implementation of 'round' found for arguments: string
- No implementation of 'round' found for arguments: string
```

The operation is `where`, `sort`, `flatten`, or `group`. When a column fails, the text is `Every row during final data
extraction failed with an error; first 3:`.

**`LIMIT` and the parser.** `LIMIT` may repeat, also after `// comment`, after several comments, and after empty lines. The
smaller one wins. `LIST`, `TABLE`, or `TASK` alone also take the added line. `csv (`, `CSV(`, `Csv(`, `csv` with a line break or
a comment before the bracket are all refused. Keywords work in small letters too: `table status from "Shapes"`.

- **An unfinished query has no line and column**: `LIST WHERE` answers `Got the end of the input`.
- **With our line added, that error moves to it**: `LIST WHERE` plus `\nLIMIT 2` gives `> 2 | LIMIT 2`, a line the agent never
  wrote. So do a `FROM`, `GROUP BY`, `AND`, `AS`, or comma at the end. An open quote still gives no place at all.
- `LIST SORT file.name DESC` is refused, because `SORT` is read as the value to list. With `FROM` before it, `SORT` works.

## What differs from the plan or the research

1. **`csv(".obsidian/app.json")` does not read the file** (finding 2 of the research). Only names ending in `.csv` can be read,
   so plugin settings in JSON are safe from this. Hidden `.csv` files are not. Finding 1 stands, with an address that ends in
   `.csv`.
2. **`index.pages.get(path)?.mtime` is not a number**, so the comparison in "Reading its own writes" needs `toMillis()`.
3. **Not every parse error has a line and column**, and the added `LIMIT` can be the line that is named.
4. **The task line is not always the line in the note**, for indented lines and unusual spaces.
5. **Dataview replaces the global `Array.isArray` when it loads and never takes that back.** Each time it is switched on or
   updated, one more wrapper is added until Obsidian restarts. After about 90 starts (counted afterwards), 100,000 calls took
   102 ms instead of 1.5, and a `TASK` over the 2,000 notes about 930 ms instead of 130. A few starts do not matter.
   `Array.isArray` is also true for Dataview's own arrays afterwards.

## What this means for the plan

| Question of D-1 | Threshold | Result, and what follows |
| --- | --- | --- |
| How long does Obsidian stand still? | Over 100 ms: `FROM` becomes a rule. Still over on a tenth: stop, ask about shape B | **Over on the whole vault, so `FROM` becomes a rule.** On a tenth the three named queries stay at 34 ms or less. The realistic `WHERE` passed 100 ms in 1 of 20 runs, a first one, with 139 ms. Taken word for word, that one run asks for the question to the user |
| How far behind is the index? | Slowest seen, doubled. Over 2 s: only warn | Ordinary notes: slowest 110 ms, so **wait at most 220 ms**. Notes of 3 MB: 2.4 s doubled, 8 MB: 6.2 s, so there **only warn**. The plan has one limit for all: 220 ms, then the warning, fits both |
| Do the times agree? | If not, `behind` needs another source | They agree. `behind` can use them, through `toMillis()` |
| Are some notes never indexed? | Whether remembering is needed | None found, so it is not needed for that. It still saves the wait on every query while a very long note is being read |
| Is a task's line exact? | Where not, say so in the schema | Not for indented lines and unusual spaces, and not unique for equal or shorter lines. Sending only the first line removes the first case |
| Does `csv(` send and read? | Confirms the refusal | It sends. It reads `.csv` files, hidden ones too, but not `app.json`. Refusing the text `csv(` closes both |

**Shape A or B?** These numbers do not speak against A, as long as a query must name a part of the vault. They also do not speak
for B: B would write the same kind of query for the same engine, so it would freeze as long. B's reasons are the patterns and
slow expressions of the research, which this trial did not measure.

**`FROM` alone is not a limit.** `FROM "Folder"` can be the whole vault, and a quarter of this one was already over 100 ms with
a `WHERE`. What decides is the number of tasks. A limit on the notes or tasks that `FROM` finds would hold better. That was not
tried.

For D-6: a check that switches Dataview on and off adds a wrapper each time, so load tests should come after a restart of
Obsidian.

## How it was measured

- With throwaway scripts on top of `scripts/e2e-load.py` and `scripts/e2e-cli.sh`. They are not in the repository.
- Freezes: the time of `api.query` by `performance.now()`, and the browser's long-task observer beside it. A deliberate freeze
  of 200 ms was seen first. The observer reports only blocks from 50 ms on, and agreed with the clock wherever it reported.
- A "first run" is the first query after Dataview was switched off and on, not after a start of Obsidian.
- **Earlier freeze numbers were thrown away.** They came from many restarts of Dataview, and the wrappers of point 5 made them
  several times too high. For the numbers here the original `Array.isArray` was put back before each restart, so there was one
  wrapper, as after a normal start.
- The lag was measured again the same way. As far as known, nothing heavy ran beside it.
- Dataview came from its GitHub release 0.5.68, with default settings.

## Not checked

- Another computer, a larger vault, and longer notes in number. The times grow with the tasks, so they are not limits for
  everybody.
- A `FROM` with a folder or link for a tenth of the vault. Only tags were used.
- A slow pattern or expression on purpose, and queries while five agents write.
- That failed rows vanish silently when only some fail, and whether an error text can hold text of a note. None did here.
- How much of the time for long notes is Obsidian's own reading.
- The first start of Dataview without its stored index, and the lag while many files change at once, such as after a sync.
- Obsidian older than 1.16.2, and Dataview 0.5.70.