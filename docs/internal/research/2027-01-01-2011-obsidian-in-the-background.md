# Obsidian in front, in the background, and minimized

**Question:** why is this API slower when Obsidian is not in front, and is it App Nap of macOS?
**Answer:** not App Nap itself. Electron puts the window's process into a state that copies App Nap as soon as nobody can see the window.
The plugin and its server run in that process. The Chromium option `disable-renderer-backgrounding` turns this off, and everything is then as
fast as in front. The plugin can set it while Obsidian runs.

Measured on 2027-01-01 with the isolated Obsidian 1.16.2 (Electron 39.8.3), macOS 14.6.1, Intel i7-9750H, on mains power. One agent, 2,000 notes.

## What each state does

| State | Process priority | Read a note, middle | Text search | 20 timers | Plain computing |
| --- | --- | --- | --- | --- | --- |
| In front | 47 | 7 to 11 ms | 55 to 78 ms | 61 to 64 ms | 141 to 168 ms |
| Not in front, still visible | 47 | 6 ms | 44 to 49 ms | 63 ms | 171 ms |
| Covered by another window | **4** | 77 to 87 ms | 301 to 904 ms | 877 to 1,132 ms | 2,050 to 2,304 ms |
| Hidden | **4** | 55 to 81 ms | 424 to 847 ms | 883 to 1,234 ms | 2,007 to 2,098 ms |
| Minimized | **4** | 25 to 55 ms | 220 to 841 ms | 707 to 1,345 ms | 1,395 to 2,142 ms |

So what counts is whether the window can be **seen**, not whether it is in front. Covered is as slow as minimized.
In the first run every search was cut short, so those search times are left out.

## Why it is not App Nap

- Only the window's process drops to priority 4. Obsidian's main process stayed at 46, also after 200 seconds minimized.
- Chromium lowers it itself: its [source](https://raw.githubusercontent.com/chromium/chromium/main/base/process/process_mac.cc) has a policy "to match the
  effect of App Nap", with low CPU priority, slower timers, and slower disk access.
- `powerSaveBlocker.start('prevent-app-suspension')` changed nothing.

App Nap could still come after more than 200 seconds. That was not tested.

## What helps

Two ways, both measured. **The option is the better one**, because a window nobody sees still stops drawing.

| Minimized | Priority | Read a note, middle | Plain computing | Frames drawn per second | CPU with one small animation |
| --- | --- | --- | --- | --- | --- |
| As it is today | 4 | 25 to 55 ms | 1,395 to 2,142 ms | 0 | 0 to 4% |
| `setBackgroundThrottling(false)` on the window | 47 | 7 to 8 ms | 141 to 147 ms | **60** | **10.5%** |
| `disable-renderer-backgrounding` | 47 | 7 ms | 146 to 152 ms | 0 | 0% |

The CPU figures are for the window's process, over 6 to 8 seconds, without the graphics process.

With Obsidian started with the option, one run each:

| State | Read a note, without and with | Text search, without and with | Plain computing, without and with |
| --- | --- | --- | --- |
| In front | 9, 8 ms | 55 to 60, 52 to 61 ms | 168, 155 ms |
| Covered | 77, 7 ms | 301 to 904, 55 to 57 ms | 2,103, 150 ms |
| Hidden | 81, 7 ms | 424 to 847, 54 to 56 ms | 2,007, 155 ms |
| Minimized | 30, 7 ms | 220 to 556, 40 to 54 ms | 1,739, 152 ms |

Idle and minimized, it used 0.1% CPU with the option and 0.0% without. Memory was about the same.

Setting the option:

- **By hand:** `open -a Obsidian --args --disable-renderer-backgrounding`, with Obsidian closed before. It lasts until Obsidian is quit. The test started
  the program directly, not through `open`.
- **By the plugin, while Obsidian runs:** `app.commandLine.appendSwitch` of Electron's main process, and `removeSwitch` to undo it. Both worked at the next
  time the window was minimized. A window that is already out of sight stays slow until it has been
  shown once. Switching `setBackgroundThrottling` off and on again speeds it up at once, but it then draws until it is shown.
- It counts for every window of Obsidian, so for other open vaults as well.
- It is Electron, not Obsidian's public API, so it belongs in `src/integrations/`, and it has to be taken back when the plugin is unloaded.

**Other plugins run at full speed in the background too.** Minimized, with the window's process measured over 7 seconds, twice each:

| | Option off | Option on |
| --- | --- | --- |
| Only this plugin | 0.1% | 0.0% |
| Smart Connections while it indexes 2,000 new notes | 24 to 33% | 50 to 55% |
| Smart Connections after it has indexed all 2,000 | 0.0% | 0.0 to 0.1% |

With the window visible that indexing took 54%, and 0.3% before the notes were added. So it is the same work, done sooner.
Minimized with the option on, the last 1,000 notes took about 35 seconds, and then the use fell to 0. Smart Connections keeps its model in memory
afterwards: about 850 MB for the window's process, with the option on or off, against 210 MB without it.

Built on 2027-01-01 as the switch "Full speed in the background", off by default.

## Corrects

- [Changelog research](2026-12-24-2148-obsidian-changelog-1.11-to-1.16.md): "timers run on time in minimized and hidden windows" since 1.15.1. They do not
  here: 35 to 67 ms each, against 3 ms in front.
- [Pilot fixes, part 4](../plans/2026-12-26-1520-first-pilot-fixes.md): most of a slow search was taken to be waiting. Computing itself is 10 to 20 times slower.

## Not checked

Obsidian 1.13, a real vault with many plugins, battery, a locked screen, several agents with the fix, Windows, and Linux. When the Mac sleeps, nothing
answers, whatever the setting.
