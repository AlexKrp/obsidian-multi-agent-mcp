# A team of agents

Several agents can work in one vault at the same time. The plugin is tested with teams of up to five.

If two agents change the same note, neither overwrites the other. The second one is told that the note changed, and what to do: read it again
first, or, when its change cannot harm the new text, such as adding a line, send it once more.

Questions to [Dataview](dataview.md) run one at a time, the agents in turn, so that Obsidian stays usable.

## Separate agents

Give each its own credential, for example a `reader` for research and a `writer` for notes. You then see who did what, and can
remove one without the other. This is also the way to go if you do not fully trust one of them.

## One agent that leads helpers

Some agents, such as Claude Code, start helpers of their own. All helpers share one connection. With a `lead` credential they
can still have different rights:

1. Everyone can only read at first.
2. The leading agent asks to change notes. You press **Allow** or **Don't allow** in Obsidian.
3. The leading agent gives each helper its own session: only reading, or changing notes in one folder.

A helper never gets more rights than the agent that started it, and it can never delete notes.

### Try it

1. Switch on **Change notes** under **Features**.
2. Create a credential with the role `lead`, and start Claude Code with its config.
3. Ask:

> Open a session named "lead" with the right to change notes, then wait until I have allowed it. Then start two
> helpers and open a session for each one: one that only reads, and one that may change notes in "Projects/Relaunch".
> Put its session id in each helper's task, and never give them yours.

If you miss the question, you find it in the plugin's settings under **Waiting for your answer**. After **Don't allow**, the agent
cannot ask again for ten minutes.

### Good to know

- **This protects you from mistakes, not from a hostile helper.** All helpers share one credential.
- **The folder limits changes only.** A helper can still read the whole vault.
- **Sessions end** after an hour unused, and when Obsidian restarts. A leading agent then has to ask you again.
- **Live sessions** in the settings shows each helper, what it may do, and who opened it.
