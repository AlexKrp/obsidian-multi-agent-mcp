# Obsidian changelog, 1.11 to 1.16.2 — what matters to this plugin

**Question:** does anything between our oldest supported Obsidian, 1.13.0, and the newest break this
plugin, or explain the bugs we found? **Answer:** nothing found breaks it, and three changes matter.

Read on 2026-12-24. Newest version: 1.16.2, public since 2026-12-22.

## What matters now

| Version | Change | For us |
| --- | --- | --- |
| 1.15.0 | Obsidian's own search ignores accents on Latin and Greek letters | Ours now does the same, on every version |
| 1.15.1 | Timers run on time in minimized and hidden windows | Keep the `MessageChannel` pause while older versions are supported |
| 1.16.1 | Settings tabs ask for their rows every time they open | Keep clearing a shown token ourselves: older versions draw the old rows again |

## What matters later

| Version | Change | When |
| --- | --- | --- |
| 1.15.1 | `FileManager.trashFile` returns `false` when a file cannot go to the system trash | Phase 4, delete |
| 1.16.0 | `FileManager.createNewNote` uses the user's default folder and template | Phase 4, create. We cannot use it while 1.13 is supported |
| 1.16.2 | A property link with no destination no longer hides a note's other properties, tags, headings, and links | Tag filters and links can miss such notes on older versions |
| 1.11.4 | `App.secretStorage` keeps secrets out of synced plugin data, encrypted since 1.11.5 | Only if we ever store a secret. Today we store hashes |
| 1.12.2 | `Plugin.registerCliHandler` adds commands to the Obsidian command line | Possible, not planned |
| 1.14.4, 1.16.2 | Installers move to Electron 43 and 45. The last one drops macOS 12 and 32-bit Windows | Phase 7, compatibility |

## Tested

`task e2e:check` and the five-agent load test passed on 1.15.1 and 1.16.2, on the code of `9a8df2c`.
The later search changes in `9fd3ea7` ran on 1.15.1 only.

## Sources and gaps

- Release pages read: [1.14.4](https://obsidian.md/changelog/2026-10-05-desktop-v1.14.4/),
  [1.14.5](https://obsidian.md/changelog/2026-10-22-desktop-v1.14.5/),
  [1.15.0](https://obsidian.md/changelog/2026-11-02-desktop-v1.15.0/),
  [1.15.1](https://obsidian.md/changelog/2026-11-12-desktop-v1.15.1/),
  [1.16.0](https://obsidian.md/changelog/2026-12-02-desktop-v1.16.0/),
  [1.16.1](https://obsidian.md/changelog/2026-12-09-desktop-v1.16.1/),
  [1.16.2](https://obsidian.md/changelog/2026-12-22-desktop-v1.16.2/).
- For 1.11 to 1.14.1, only the
  [plugin API changelog](https://raw.githubusercontent.com/obsidianmd/obsidian-api/master/CHANGELOG.md),
  which leaves things out.
- Nothing was found about 1.11.1 to 1.11.3, 1.12.1, 1.13.2, 1.13.3, 1.14.2, and 1.14.3.
- A subagent read the pages and paraphrased them. Open the page before relying on a detail.
