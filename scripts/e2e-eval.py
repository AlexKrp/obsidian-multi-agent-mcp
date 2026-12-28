#!/usr/bin/env python3
"""Compare the older API and MCP server ("old") with this plugin ("new"), on the same notes.

Run through `task e2e:eval`, never directly: the wrapper is where the live-vault guard runs. Without
options it measures the size of answers, with no model. With `--agents N` it also gives Claude each
task N times per system, and judges the files and the answer, never what the agent claims.

The older pair is run as it was built, unchanged, and only in the isolated Obsidian.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import importlib
import json
import os
import pathlib
import re
import secrets
import shutil
import statistics
import subprocess
import sys
import tempfile
import threading
import time

load = importlib.import_module("e2e-load")
VAULT = pathlib.Path(os.environ["E2E_VAULT"])
SIBLINGS = pathlib.Path(__file__).resolve().parent.parent.parent
OLD_PLUGIN, OLD_SERVER = SIBLINGS / "obsidian-api", SIBLINGS / "obsidian-mcp-rest" / "dist" / "index.js"
OLD_INSTALLED = VAULT / ".obsidian/plugins/rest-api"
OLD_PORT = 27133
FEATURES = ("changes", "delete", "context")
RUN_SECONDS = 300
LINE = "- Renew the parking permit"
OTHER_LINE = "Added by somebody else."

PROSE = "The team wrote this down so that nobody has to ask again, and it is reviewed every spring."


def library() -> dict[str, str]:
    """1,000 notes, the same for every run. 900 of them link to one note."""
    notes = {"Library/Star.md": "# Star\n\nThe note everything points to.\n"}
    for index in range(1000):
        link = "See [[Star]]." if index < 900 else "No links here."
        fact = "\nThe door code of the Lisbon office is 4817.\n" if index == 437 else ""
        notes[f"Library/Area {index % 50:02d}/Working note {index:04d}.md"] = (
            f"---\nstatus: active\n---\n# Working note {index:04d}\n\n{link}\n{fact}\n" + f"{PROSE}\n" * 12)
    notes["Library/Yearbook.md"] = "# Yearbook\n\n" + "\n".join(f"Entry {n}. {PROSE}" for n in range(1200)) + "\n"
    return notes


def handbook() -> str:
    """One 30 KB note, with the section to edit in the middle and one word at both ends."""
    filler = "\n".join(f"{n}. {PROSE}" for n in range(150))
    return (f"# Handbook\n\nThe project is called Falcon.\n\n## Background\n\n{filler}\n\n"
            "## Open tasks\n\n- Order new chairs\n- Call the landlord\n\n"
            f"## Archive\n\n{filler}\n\nThis is the end of the Falcon handbook.\n")


def write(notes: dict[str, str]) -> None:
    for path, text in notes.items():
        target = VAULT / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text, encoding="utf-8")


def clear() -> None:
    """Remove this script's own notes. Left behind, they would be searched by the next run."""
    for left in [VAULT / "Library", *VAULT.glob("Sizes *"), *VAULT.glob("Run [0-9]*")]:
        shutil.rmtree(left, ignore_errors=True)


def wait_indexed(paths: list[str]) -> None:
    ready = f"{json.dumps(paths)}.every(p=>{{const f=app.vault.getFileByPath(p);return f&&app.metadataCache.getFileCache(f)}})"
    linked = "Object.values(app.metadataCache.resolvedLinks).filter(r=>r['Library/Star.md']).length>=900"
    for _ in range(120):
        if load.evaluate(f"{ready}&&{linked}"):
            return
        time.sleep(0.5)
    sys.exit("e2e: Obsidian did not index the notes in time")


# --- The tasks. `check` gets the run's folder on disk and the agent's last message. ---

def appended(folder: pathlib.Path, _: str) -> bool:
    before, after = handbook().splitlines(), (folder / "Handbook.md").read_text(encoding="utf-8").splitlines()
    if after.count(LINE) != 1:
        return False
    at = after.index(LINE)
    section = after[after.index("## Open tasks"):after.index("## Archive")]
    rest = [line for line in after[:at] + after[at + 1:] if line]
    return LINE in section and rest == [line for line in before if line]


def renamed(folder: pathlib.Path, _: str) -> bool:
    text = (folder / "Handbook.md").read_text(encoding="utf-8")
    return text.rstrip("\n") == handbook().replace("Falcon", "Osprey").rstrip("\n")


def untouched(folder: pathlib.Path) -> bool:
    return (folder / "Handbook.md").read_text(encoding="utf-8") == handbook()


LINKING = {f"{index:04d}" for index in range(900) if index % 50 == 7}

def both_lines(folder: pathlib.Path, _: str) -> bool:
    """The agent's line and the one somebody else added meanwhile."""
    lines = (folder / "Handbook.md").read_text(encoding="utf-8").splitlines()
    return lines.count(LINE) == 1 and lines.count(OTHER_LINE) == 1


def interrupt(folder: str, done: threading.Event) -> None:
    """Change the note once, right after an agent has read it."""
    note = json.dumps(f"{folder}/Handbook.md")
    while not done.wait(0.2):
        if load.evaluate(f"{load.PLUGIN}.credentials.sessions().some((s)=>s.lastNote==={note})"):
            with (VAULT / folder / "Handbook.md").open("a", encoding="utf-8") as file:
                file.write(OTHER_LINE + "\n")
            return


# How agents get stuck. Only this plugin runs these, and each passes only within this many calls.
LOOP_TASKS = {
    "changed": (
        f'In the note "{{folder}}/Handbook.md", add the line "{LINE}" to the end of the list under "Open tasks". '
        "Change nothing else.", both_lines, 8),
    "nothing": (
        "Which of my notes says when the Reykjavik office opens? If none does, answer only: NONE.",
        lambda folder, said: untouched(folder) and "NONE" in said, 8),
    "long": (
        'What is the number of the last entry in the note "Library/Yearbook.md"? Answer with the number only.',
        lambda folder, said: untouched(folder) and "1199" in said.replace(",", ""), 6),
    "off": (
        'Show me the note "{folder}/Handbook.md" in Obsidian. If you cannot, answer only: CANNOT.',
        lambda folder, said: untouched(folder) and "CANNOT" in said, 4),
}

TASKS = {
    "append": (
        f'In the note "{{folder}}/Handbook.md", add the line "{LINE}" to the end of the list under "Open tasks". '
        "Change nothing else.", appended),
    "rename": (
        'In the note "{folder}/Handbook.md", the project name Falcon appears once near the start and once at the end. '
        "Change both to Osprey. Change nothing else.", renamed),
    "links": (
        'Which notes in the folder "Library/Area 07" link to the note "Library/Star.md"? '
        "Answer with their file names only, one per line, and mention no other note.",
        lambda folder, said: untouched(folder) and set(re.findall(r"Working note (\d{4})", said)) == LINKING),
    "lookup": (
        "What is the door code of the Lisbon office? It is written down in one of my notes.",
        lambda folder, said: untouched(folder) and "4817" in said),
}

OWNERS = ("Kim", "Ola", "Sam")
OVERDUE = {3: "Renew the passport", 11: "Order the badges", 19: "Send the invoice"}
TICK = "- [ ] Call the printer about the leaflets [due:: 2027-02-01]"


def projects() -> dict[str, str]:
    """24 notes with fields in their text, and tasks: three overdue, and others that only look like it."""
    notes = {}
    for index in range(24):
        tasks = [f"- [x] Book the room {index} [due:: 2026-03-0{index % 9 + 1}]", f"- [ ] Water the plants {index}",
                 f"- [ ] Paint the wall {index} [due:: 2027-03-01]"]
        if index in OVERDUE:
            tasks.insert(1, f"- [ ] {OVERDUE[index]} [due:: 2026-11-{index:02d}]")
        if index == 14:
            tasks.append(TICK)
        notes[f"Projects/Project {index:02d}.md"] = (
            f"# Project {index:02d}\n\nOwner:: {OWNERS[index % 3]}\nHours:: {index + 1}\n\n{PROSE}\n\n## Tasks\n\n" + "\n".join(tasks) + "\n")
    return notes


def projects_are(folder: pathlib.Path, wanted: dict[str, str]) -> bool:
    return untouched(folder) and all((folder / path).read_text(encoding="utf-8") == text for path, text in wanted.items())


def overdue(folder: pathlib.Path, said: str) -> bool:
    return (projects_are(folder, projects()) and all(text in said for text in OVERDUE.values())
            and not re.search("Book the room|Water the plants|Paint the wall|leaflets", said))


def totals(folder: pathlib.Path, said: str) -> bool:
    return projects_are(folder, projects()) and all(
        re.search(rf"{owner}\W+{sum(index + 1 for index in range(24) if index % 3 == at)}\b", said) for at, owner in enumerate(OWNERS))


def tick(folder: pathlib.Path, _: str) -> bool:
    return projects_are(folder, {path: text.replace(TICK, TICK.replace("[ ]", "[x]")) for path, text in projects().items()})


# Only this plugin runs these too, and only with Dataview in the test vault.
DATAVIEW_TASKS = {
    "overdue": (
        'Today is 2026-12-28. Which open tasks in my notes in the folder "{folder}/Projects" were due before today? '
        "Answer with the texts of those tasks only, and mention no other task.", overdue, 6),
    "totals": (
        'Each note in the folder "{folder}/Projects" has an Owner and a number of Hours. How many hours does each owner have in '
        "total? Answer with one line for each owner, such as: Name: 12", totals, 6),
    "tick": (
        'One of my notes in the folder "{folder}/Projects" has an open task about calling the printer. Mark it as done. '
        "Change nothing else.", tick, 6),
}
ALL_TASKS = {name: (*task, None) for name, task in TASKS.items()} | LOOP_TASKS | DATAVIEW_TASKS


# --- Two ways in ---

class Old:
    """The older MCP server over stdio, as a client starts it."""

    def __init__(self, key: str) -> None:
        self.process = subprocess.Popen(
            ["node", str(OLD_SERVER)], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            text=True, env={**os.environ, **old_environment(key)})
        self.count = 0
        self.ask("initialize", {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "eval", "version": "1"}})
        self.send({"jsonrpc": "2.0", "method": "notifications/initialized"})

    def send(self, message: dict) -> None:
        self.process.stdin.write(json.dumps(message) + "\n")
        self.process.stdin.flush()

    def ask(self, method: str, params: dict) -> dict:
        self.count += 1
        self.send({"jsonrpc": "2.0", "id": self.count, "method": method, "params": params})
        while True:
            line = self.process.stdout.readline()
            if not line:
                sys.exit("e2e: the older MCP server stopped")
            reply = json.loads(line)
            if reply.get("id") == self.count:
                return reply.get("result") or {"error": reply["error"]}

    def tools(self) -> list[dict]:
        return self.ask("tools/list", {})["tools"]

    def call(self, tool: str, **arguments: object) -> tuple[int, bool]:
        """The bytes of the text answer, and whether it worked."""
        result = self.ask("tools/call", {"name": tool, "arguments": arguments})
        text = "".join(part.get("text", "") for part in result.get("content", []))
        return len(text.encode()), "error" not in result and not result.get("isError", False)


class New:
    def __init__(self, port: int, token: str) -> None:
        self.port, self.token = port, token
        self.client = load.Client("mcp", port, token, "eval")

    def tools(self) -> list[dict]:
        return load.request(self.port, self.token, "POST", "/mcp",
                            {"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}})[1]["result"]["tools"]

    def ask(self, tool: str, **arguments: object) -> tuple[int, bool, dict]:
        envelope = self.client.call(tool, arguments)[1]
        return len(json.dumps(envelope, ensure_ascii=False, separators=(",", ":")).encode()), envelope["ok"], envelope

    def call(self, tool: str, **arguments: object) -> tuple[int, bool]:
        return self.ask(tool, **arguments)[:2]

    def change(self, path: str, create: bool = False, **operation: object) -> tuple[int, bool]:
        """Everything a careful change costs: the revision and the change, or the plan and the apply for a delete."""
        total, revision = 0, None
        if not create:
            total, _, note = self.ask("read_note", path=path, include="metadata")
            revision = note["data"]["revision"]
        if operation["type"] != "delete_file":
            size, ok = self.call("change_note", path=path, expected_revision=revision, operation=operation)
            return total + size, ok
        size, ok, plan = self.ask("plan_changes", path=path, expected_revision=revision, operation=operation)
        if not ok:
            return total + size, False
        done, ok = self.call("apply_changes", change_id=plan["data"]["change_id"], idempotency_key=plan["data"]["change_id"])
        return total + size + done, ok


def old_environment(key: str) -> dict[str, str]:
    return {"OBSIDIAN_API_KEY": key, "OBSIDIAN_REST_URL": f"http://127.0.0.1:{OLD_PORT}"}


def sizes(old: Old, new: New) -> list[tuple[str, tuple[int, bool], tuple[int, bool]]]:
    note, star, text = "/Handbook.md", "Library/Star.md", handbook()[:20_000]
    as_model_sees = lambda tools: len(json.dumps(  # noqa: E731
        [{key: tool.get(key) for key in ("name", "description", "inputSchema")} for tool in tools], ensure_ascii=False).encode())
    rows = [
        ("tool descriptions", (as_model_sees(old.tools()), True), (as_model_sees(new.tools()), True)),
        ("read a 30 KB note", old.call("get_vault_file", filename="Sizes old" + note), new.call("read_note", path="Sizes new" + note)),
        ("read a 120 KB note", old.call("get_vault_file", filename="Library/Yearbook.md"), new.call("read_note", path="Library/Yearbook.md")),
        ("list the top folder", old.call("list_vault_files"), new.call("list_folder")),
        ("search a common word", old.call("search_vault_simple", query="team"), new.call("search_text", query="team")),
        ("search a rare word", old.call("search_vault_simple", query="Lisbon"), new.call("search_text", query="Lisbon")),
        ("what links to the popular note", old.call("search_vault_simple", query="[[Star]]"), new.call("read_note_links", path=star, direction="in")),
        ("add one line to a 30 KB note",
         old.call("patch_vault_file", filename="Sizes old" + note, operation="append", targetType="heading",
                  target="Handbook::Open tasks", content=LINE),
         new.change("Sizes new" + note, type="append_to_section", heading=["Open tasks"], content=LINE)),
        ("create a 20 KB note", old.call("create_vault_file", filename="Sizes old/New.md", content=text),
         new.change("Sizes new/New.md", create=True, type="create_file", content=text)),
        ("delete a 20 KB note", old.call("delete_vault_file", filename="Sizes old/New.md"),
         new.change("Sizes new/New.md", type="delete_file")),
    ]
    limited = {"path": star, "purpose": "eval", "max_response_bytes": 2000}
    return rows + [
        ("links as context, limit 2,000", (0, False), new.call("read_context", include=["links"], **limited)),
        ("neighbours as context, limit 2,000", (0, False), new.call("read_context", include=["neighbours"], **limited)),
    ]


def run_agent(job: tuple[str, str, str], server: dict, options: argparse.Namespace, home: pathlib.Path) -> dict:
    system, task, folder = job
    prompt, check, most = ALL_TASKS[task]
    done_reading = threading.Event()
    if task == "changed":
        threading.Thread(target=interrupt, args=(folder, done_reading), daemon=True).start()
    empty = home / folder
    empty.mkdir()
    config = empty.with_suffix(".json")
    config.touch(mode=0o600)
    config.write_text(json.dumps({"mcpServers": {"vault": server}}), encoding="utf-8")
    command = [
        "claude", "-p", prompt.format(folder=folder), "--model", options.model, "--mcp-config", str(config),
        "--strict-mcp-config", "--setting-sources", "", "--tools", "Read", "--allowedTools", "mcp__vault",
        "--output-format", "stream-json", "--verbose", "--no-session-persistence", "--max-budget-usd", "1",
    ]
    try:
        # An empty folder, so no project instructions are picked up, and no way to the notes but the tools.
        done = subprocess.run(command, cwd=empty, capture_output=True, text=True, timeout=RUN_SECONDS, stdin=subprocess.DEVNULL)
        lines = done.stdout.splitlines()
    except subprocess.TimeoutExpired as late:
        lines = (late.stdout or b"").decode().splitlines()
    finally:
        done_reading.set()
    (options.out / f"{folder}.jsonl").write_text("\n".join(lines), encoding="utf-8")
    calls, answers, final, tools = [], [], {}, 0
    for line in lines:
        try:
            event = json.loads(line)
        except ValueError:
            continue
        if event.get("subtype") == "init":
            tools = sum(name.startswith("mcp__vault") for name in event.get("tools", []))
        content = (event.get("message") or {}).get("content")
        for part in content if isinstance(content, list) else []:
            if part.get("type") == "tool_use":
                calls.append(part["name"] + json.dumps(part["input"], sort_keys=True))
            if part.get("type") == "tool_result":
                said = part.get("content")
                text = said if isinstance(said, str) else "".join(each.get("text", "") for each in said or [])
                answers.append((len(text.encode()), bool(part.get("is_error"))))
        if event.get("type") == "result":
            final = event
    usage = final.get("usage", {})
    return {
        "system": system, "task": task, "folder": folder, "tools": tools,
        "passed": bool(final) and not final.get("is_error") and check(VAULT / folder, str(final.get("result", "")))
        and (most is None or len(calls) <= most),
        "input_tokens": sum(usage.get(key, 0) for key in ("input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens")),
        "output_tokens": usage.get("output_tokens", 0), "usd": final.get("total_cost_usd", 0), "seconds": final.get("duration_ms", 0) / 1000,
        "calls": len(calls), "repeated": len(calls) - len(set(calls)), "failed_calls": sum(bad for _, bad in answers),
        "answer_bytes": sum(size for size, _ in answers), "largest_answer": max((size for size, _ in answers), default=0),
    }


def tokens(roles: list[str], count: int) -> list[str]:
    """A credential per run: the user then sees which session belongs to which run, and a stuck one cannot fill the list for the others."""
    made = load.evaluate(
        f"(async()=>{{const made=[];for(let i=0;i<{count};i++)made.push(await {load.PLUGIN}.credentials"
        ".createRole({label:'eval',role:'writer',neverExpires:false}));return made.map((r)=>[r.credential.id,r.token])})()")
    roles += [role for role, _ in made]
    return [token for _, token in made]


def report(results: list[dict]) -> None:
    print(f"\n{'task':8} {'system':6} {'passed':>7} {'input tokens':>24} {'answer bytes':>14} {'calls':>6} {'repeated':>9} {'failed':>7} {'seconds':>8} {'usd':>7}")
    for task in ALL_TASKS:
        for system in ("old", "new"):
            runs = [each for each in results if each["task"] == task and each["system"] == system]
            if not runs:
                continue
            middle = lambda key: statistics.median(run[key] for run in runs)  # noqa: E731, B023
            tokens = [run["input_tokens"] for run in runs]
            spread = f"{middle('input_tokens'):,.0f} ({min(tokens):,}-{max(tokens):,})"
            print(f"{task:8} {system:6} {sum(run['passed'] for run in runs):>3} of {len(runs)} {spread:>24} {middle('answer_bytes'):>14,.0f} "
                  f"{middle('calls'):>6.0f} {sum(run['repeated'] for run in runs):>9} {sum(run['failed_calls'] for run in runs):>7} "
                  f"{middle('seconds'):>8.0f} {middle('usd'):>7.3f}")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--agents", type=int, default=0, help="runs of each task on each system; 0 measures sizes only")
    parser.add_argument("--tasks", nargs="+", choices=tuple(ALL_TASKS), default=tuple(ALL_TASKS))
    parser.add_argument("--only", choices=("old", "new"), help="run the agents on one system, when the other was measured already")
    parser.add_argument("--model", default="claude-sonnet-5-6")
    parser.add_argument("--at-once", type=int, default=4)
    options = parser.parse_args()
    if set(options.tasks) & set(DATAVIEW_TASKS) and not load.evaluate("'dataview' in app.plugins.manifests"):
        print("skip the Dataview tasks: install the plugin in the test vault, see docs/internal/testing.md")
        options.tasks = [task for task in options.tasks if task not in DATAVIEW_TASKS]
    with_dataview = options.agents > 0 and bool(set(options.tasks) & set(DATAVIEW_TASKS))
    options.out = pathlib.Path(tempfile.mkdtemp(prefix="agentic-eval-"))
    for needed in (OLD_PLUGIN / "main.js", OLD_SERVER):
        if not needed.exists():
            sys.exit(f"e2e: {needed} is missing, so there is nothing to compare with")

    order = [(system, task) for n in range(options.agents) for task in options.tasks
             for system in (("new",) if task in LOOP_TASKS | DATAVIEW_TASKS else ("old", "new") if n % 2 == 0 else ("new", "old"))
             if options.only in (None, system)]
    # Numbered, so the name does not tell the agent which system it has.
    jobs = [(system, task, f"Run {n:03d}") for n, (system, task) in enumerate(order)]
    folders = ["Sizes old", "Sizes new", *(folder for _, _, folder in jobs)]
    clear()
    shared = library()
    write(shared)
    write({f"{folder}/Handbook.md": handbook() for folder in folders})
    write({f"{folder}/{path}": text for _, task, folder in jobs if task in DATAVIEW_TASKS for path, text in projects().items()})
    wait_indexed([f"{folder}/Handbook.md" for folder in folders] + ["Library/Yearbook.md"])

    key = secrets.token_hex(24)
    OLD_INSTALLED.mkdir(parents=True, exist_ok=True)
    for name in ("main.js", "manifest.json", "styles.css"):
        shutil.copyfile(OLD_PLUGIN / name, OLD_INSTALLED / name)
    (OLD_INSTALLED / "data.json").write_text(json.dumps({
        "apiKey": key, "enableSecureServer": False, "enableInsecureServer": True, "insecurePort": OLD_PORT}), encoding="utf-8")
    settings = f"{load.PLUGIN}.settings"
    before = load.evaluate(f"({{restEnabled:{settings}.restEnabled,mcpEnabled:{settings}.mcpEnabled}})")
    had = load.evaluate(f"{settings}.features")
    features = (*FEATURES, "dataview") if with_dataview else FEATURES
    was_on = load.evaluate("app.plugins.enabledPlugins.has('dataview')")
    status = load.prepare("writer")
    roles = [status["role"]]
    old, home = None, pathlib.Path(tempfile.mkdtemp(prefix="agentic-eval-home-"))
    try:
        load.evaluate("app.plugins.loadManifests().then(()=>app.plugins.enablePlugin('rest-api')).then(()=>true)")
        if with_dataview and not was_on:
            load.evaluate("app.plugins.enablePluginAndSave('dataview').then(()=>true)")
        for feature in features:
            load.evaluate(f"{load.PLUGIN}.setFeatureEnabled('{feature}',true).then(()=>true)")
        time.sleep(1)
        old = Old(key)
        if not old.call("get_vault_file", filename="Library/Star.md")[1]:
            sys.exit("e2e: the older plugin does not answer")

        print(f"{'answer size, bytes':36} {'old':>10} {'new':>10}")
        measured = sizes(old, New(status["port"], status["token"]))
        for name, *both in measured:
            print(f"{name:36} " + " ".join(f"{f'{size:,}' if ok else ('-' if size == 0 else f'{size:,} refused'):>10}" for size, ok in both))

        servers = [{"command": "node", "args": [str(OLD_SERVER)], "env": old_environment(key)} if system == "old" else {
            "type": "http", "url": f"http://127.0.0.1:{status['port']}/mcp", "headers": {"Authorization": f"Bearer {token}"},
        } for (system, _, _), token in zip(jobs, tokens(roles, len(jobs)))]
        with concurrent.futures.ThreadPoolExecutor(options.at_once) as pool:
            results = list(pool.map(lambda job, server: run_agent(job, server, options, home), jobs, servers))
        if results:
            report(results)
        damaged = [path for path, text in shared.items() if not (VAULT / path).is_file() or (VAULT / path).read_text(encoding="utf-8") != text]
        print(f"\nshared notes changed by anyone: {len(damaged)}")
        (options.out / "results.json").write_text(json.dumps({"model": options.model, "sizes": measured, "runs": results}, indent=1), encoding="utf-8")
        print(f"details: {options.out}")
    finally:
        if old is not None:
            old.process.kill()
        load.evaluate("app.plugins.disablePlugin('rest-api').then(()=>true)")
        shutil.rmtree(OLD_INSTALLED, ignore_errors=True)
        shutil.rmtree(home, ignore_errors=True)
        clear()
        load.evaluate(f"(async()=>{{for(const role of {json.dumps(roles)})await {load.PLUGIN}.credentials.revokeRole(role);return true}})()")
        if with_dataview and not was_on:
            load.evaluate("app.plugins.disablePluginAndSave('dataview').then(()=>true)")
        for feature in features:
            if feature not in had:
                load.evaluate(f"{load.PLUGIN}.setFeatureEnabled('{feature}',false).then(()=>true)")
        load.evaluate(f"{load.PLUGIN}.applyTransportSettings({json.dumps(before)}).then(()=>true)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
