# How an agent learns what a template asks

**Question:** can an agent get everything a Templater template asks in the first call, and create the note in the second?
**Answer:** yes, without a new tool. The first call is the ordinary attempt without answers. Instead of stopping at the
first question, the template runs on with stand-in answers, and the refusal lists every question it met.

Measured on 2026-12-25 in Obsidian 1.16.2 with Templater 2.27.0. The numbers under "Collected" are from the finished build.

## Two faults found on the way, now fixed

| Fault | Effect |
| --- | --- |
| A template that repeats a question until it likes the answer never pauses, so the ten-second limit cannot fire | **Obsidian freezes** and has to be killed. Needs the "Templates" switch and an answer the template rejects |
| Questions without a text all count as "Choose", so two different pick-lists share one answer | The template can never be finished. The agent goes back and forth between the two |

## What templates ask

In the trial of 38 real templates: 4 ask nothing, 24 ask one thing, and 10 ask two to five or more. All of them ask from scripts
(`tp.user`), so the template's text shows no question. The scripts check answers and can fail on a made-up one.

## Options

| Option | Verdict |
| --- | --- |
| **Collect the questions during the first attempt** | **Recommended.** No new tool, and a template that asks nothing is still one call |
| A tool that describes a template | Always one call more, and its text is sent with every request. The tool list is 19,968 of its 20,000 bytes |
| Find the questions by reading the template's text | Finds none in the real templates, because scripts ask them |
| MCP's own way to ask (`InputRequiredResult` with elicitation) | It asks the person, not the agent, and only if the client supports it |
| Remember the questions from the last use | The first use stays slow, and lists read from the vault go stale |

MCP says input problems belong in a result with `isError`, because agents can correct themselves from it. That is what the refusal is.

## Measured

An agent that answers everything it is asked, calls until the plan is ready, and bytes both ways:

| Template | Today | Collected |
| --- | --- | --- |
| Asks nothing | 1 call, 778 B | 1 call, 778 B |
| One pick-list | 2 calls, 1,618 B | 2 calls, 1,603 B |
| 2 questions | 3 calls, 2,232 B | 2 calls, 1,678 B |
| 3 questions | 4 calls, 3,122 B | 2 calls, 1,844 B |
| 4 questions, some JSON | 5 calls, 4,072 B | 2 calls, 2,039 B |
| 5 questions | 6 calls, 4,366 B | 2 calls, 1,921 B |
| Second question depends on the first answer | 3 calls | 3 calls |
| Two pick-lists without a text | **never** | 2 calls |
| Asks, then moves a file, which is refused | 2 calls | 2 calls |
| Repeats a question until it likes the answer | **freezes Obsidian** | asked again, by number |

Every call also sends the conversation so far again, so a saved call is worth far more than the bytes shown. For the 38 real
templates this is about 72 calls in place of 92, all of it from the 10 that ask more than one thing. No agent was run.

## Design

1. The refusal carries `questions`: for each the text, up to 50 choices and how many there are, and the default.
2. The stand-in is the default, the first choice, or `1`, which is valid as text, a number, JSON, and a file name.
3. A second question with the same text becomes `Choose (2)`.
4. After 50 questions in one run the template is stopped.
5. If the run fails on a stand-in, the questions found so far are listed, and the next call finds the rest.
6. A refused function, such as moving a file, is reported before any question is answered.
7. Answers to questions that were not asked are named, so a misspelt one is seen at once.
8. The list is cut at 4,000 bytes, choices first, and says so.
9. An unknown template path is refused with the paths of the templates, up to 2,000 bytes.

## As built

- **A refused function after an open question does not refuse the template** (6), because the real answer may lead elsewhere. The
  questions are listed, and the message names the function.
- **A template that repeats a question** lists it once. When the agent's answer was not accepted, it is asked for `Question (2)`.
- **`tp.web` and shell commands** end the run while a question is open.
- **With shell commands switched on in Templater, every template failed**, because Templater prepared them with its own functions,
  which read the new note before it exists. They get the guarded ones now.
- **The script's message is passed on**, cut to 200 characters and without paths outside the vault. The user decided this.

## Risk

The template's code runs once with made-up answers. It cannot write to the vault, as today. But a script that calls a web address or
runs a shell command would do so with `1`. So `tp.web` and Templater's shell commands do not run while a question is open. A script that does this in its own code cannot be stopped, by this or by the current version.

## Sources

- [MCP 2026-07-28, multi round-trip requests](https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/mrtr) and
  [tools, error handling](https://modelcontextprotocol.io/specification/2026-07-28/server/tools)
- [Anthropic, writing tools for agents](https://www.anthropic.com/engineering/writing-tools-for-agents): fewer tools that do more in one
  call, short answers, and errors that say what to do
- [Templater, system module](https://silentvoid13.github.io/Templater/internal-functions/internal-modules/system-module.html), and its
  code in version 2.27.0
