"""The write half of `task e2e:load`: a team changing one note at the same moment.

Run as `task e2e:load -- --writes`, over either transport. In each round every agent reads the shared
note, then all of them plan and apply together, so nearly every round has a conflict. Each agent adds one
line of its own, retries twice after a conflict, and gives up after that, as docs/internal/write-model.md tells it
to. Some answers are thrown away and asked for again with the same key.

The agents hold what an orchestrator gave them: sessions of its own, which change notes in one folder only.

With `--append` they add their lines without reading the note first, and then correct them there, also without
reading. Then nobody may meet a conflict.

The proof is the note itself: every line that was reported as applied is there once, and no other line is.
"""

from __future__ import annotations

import json
import threading
import time
import uuid

RETRIES = 2
APPLY_P95_MS = 1000


class Writer(threading.Thread):
    def __init__(self, index: int, client, run: "Run") -> None:
        super().__init__(daemon=True)
        self.index, self.client, self.run_ = index, client, run
        self.applied: list[tuple[str, str]] = []
        self.given_up: list[str] = []
        self.conflicts = self.lost = self.made = 0
        self.apply_ms: list[float] = []
        self.wrong: list[str] = []

    def call(self, tool: str, arguments: dict) -> tuple[int, dict]:
        for _ in range(6):
            status, payload = self.client.call(tool, arguments)
            if status != 429:
                break
            time.sleep(payload["error"]["recovery"]["parameters"]["retry_after_ms"] / 1000)
        return status, payload

    def append(self, note: str, line: str, together: bool, lose: bool) -> None:
        """Add a line, and then correct it, both without reading the note."""
        added, corrected = f"{line} open", f"{line} done"
        if self.blind(note, {"type": "append_to_section", "content": added}, together, lose):
            fix = {"type": "replace_text", "find": added, "replace": corrected, "expected_count": 1}
            self.applied.append((note, corrected if self.blind(note, fix, together, lose) else added))

    def blind(self, note: str, operation: dict, together: bool, lose: bool) -> bool:
        body = {"path": note, "expected_revision": "any", "operation": operation}
        if together:
            self.run_.barrier.wait()
        if lose:
            self.client.call("change_note", body, lose=True)
            self.lost += 1
        started = time.monotonic()
        status, answer = self.call("change_note", body)
        self.apply_ms.append((time.monotonic() - started) * 1000)
        if status != 200:
            self.conflicts += answer["error"]["code"] == "REVISION_CONFLICT"
            self.given_up.append(str(operation))
            self.wrong.append(f"unexpected refusal: {answer['error']}")
            return False
        again = self.call("change_note", body)[1]
        if again.get("data") != answer["data"] or "already done" not in again["meta"]["warnings"][0]:
            self.wrong.append(f"a repeated request answered differently: {again}")
        self.made += 1
        return True

    def add(self, note: str, line: str, together: bool, lose: bool) -> None:
        if self.run_.append:
            return self.append(note, line, together, lose)
        key = str(uuid.uuid4())
        for attempt in range(1 + RETRIES):
            status, read = self.call("read_note", {"path": note, "include": "metadata"})
            if together and attempt == 0:
                self.run_.barrier.wait()
            status, plan = self.call("plan_changes", {
                "path": note, "expected_revision": read["data"]["revision"],
                "operation": {"type": "append_to_section", "content": line},
            })
            if status == 200:
                body = {"change_id": plan["data"]["change_id"], "idempotency_key": key}
                if lose:
                    self.client.call("apply_changes", body, lose=True)
                    self.lost += 1
                started = time.monotonic()
                status, answer = self.call("apply_changes", body)
                self.apply_ms.append((time.monotonic() - started) * 1000)
                if status == 200:
                    again = self.call("apply_changes", body)[1]
                    if again.get("data") != answer["data"] or not again["meta"]["warnings"]:
                        self.wrong.append(f"a repeated key answered differently: {again}")
                    self.applied.append((note, line))
                    self.made += 1
                    return
                plan = answer
            if plan["error"]["code"] != "REVISION_CONFLICT":
                self.wrong.append(f"unexpected refusal: {plan['error']}")
                return
            self.conflicts += 1
        self.given_up.append(line)

    def run(self) -> None:
        try:
            while self.run_.next_round():
                number = self.run_.rounds
                self.add(self.run_.shared, f"- round {number} agent {self.index}", True, (number + self.index) % 3 == 0)
                self.add(self.run_.own(self.index), f"- round {number}", False, False)
        except Exception as error:  # noqa: BLE001 - reported by the main thread, which fails the run
            self.wrong.append(f"{type(error).__name__}: {error}")
            self.run_.barrier.abort()


class Run:
    def __init__(self, agents: int, seconds: float, append: bool) -> None:
        self.append = append
        self.folder = f"Writes {int(time.time())}"
        self.shared = f"{self.folder}/Shared.md"
        self.rounds, self.running, self.ends = 0, True, time.monotonic() + seconds
        self.barrier = threading.Barrier(agents)
        self.start = threading.Barrier(agents, action=self.advance)

    def advance(self) -> None:
        self.running = self.rounds < 3 or time.monotonic() < self.ends
        self.rounds += self.running

    def next_round(self) -> bool:
        self.start.wait()
        return self.running

    def own(self, index: int) -> str:
        return f"{self.folder}/Agent {index}.md"


def main(load, options) -> int:
    features = f"{load.PLUGIN}.settings.features"
    was_on = load.evaluate(f"{features}.includes('changes')")
    load.evaluate(f"{load.PLUGIN}.setFeatureEnabled('changes',true).then(()=>true)")
    status = load.prepare("lead")
    if status["state"] != "listening":
        raise SystemExit(f"e2e: the listener did not start: {status}")
    load.set_window(options.window, options.hidden_for)
    load.prove_freezes_are_seen()
    load.evaluate("(window.__load.long.length=0,true)")

    run = Run(options.agents, options.seconds, options.append)
    way = (options.transport, status["port"], status["token"])
    lead = load.Client(*way, "lead", rights="write")
    load.evaluate(f"({load.PLUGIN}.decide({json.dumps(lead.id)},true),true)")
    team = [
        Writer(index, load.Client(*way, f"writer-{index}", lead, rights="write", folder=run.folder), run)
        for index in range(options.agents)
    ]
    for note in [run.shared, *(run.own(index) for index in range(options.agents))]:
        plan = team[0].call("plan_changes", {
            "path": note, "expected_revision": None, "operation": {"type": "create_file", "content": "# Log\n"},
        })[1]
        team[0].call("apply_changes", {"change_id": plan["data"]["change_id"], "idempotency_key": note})
    for writer in team:
        writer.start()
    for writer in team:
        writer.join()

    outside = [
        writer.call("plan_changes", {
            "path": "Outside.md", "expected_revision": None, "operation": {"type": "create_file", "content": "x"},
        })[1] for writer in team
    ]
    time.sleep(0.5)
    long = load.evaluate("window.__load.long")
    # From the disk, not through the API that is being tested.
    lines = {
        note: load.evaluate(f"app.vault.adapter.read({json.dumps(note)})").splitlines()[1:]
        for note in {run.shared, *(run.own(index) for index in range(options.agents))}
    }
    applied = [each for writer in team for each in writer.applied]
    made = sum(writer.made for writer in team)
    conflicts = sum(writer.conflicts for writer in team)
    recorded = load.evaluate(
        f"{load.PLUGIN}.changes.recent(1e9).filter(({{record:r}})=>r.outcome==='applied'"
        f"&&['append_to_section','replace_text'].includes(r.operation)&&r.path.startsWith({json.dumps(run.folder + '/')})).length"
    )
    writes = load.evaluate(
        f"{load.PLUGIN}.credentials.sessions().filter((s)=>s.parentId==={json.dumps(status['role'])})"
        ".reduce((n,s)=>n+s.writes,0)"
    )
    load.evaluate(f"{load.PLUGIN}.credentials.revokeRole({json.dumps(status['role'])}).then(()=>true)")
    if not was_on:
        load.evaluate(f"{load.PLUGIN}.setFeatureEnabled('changes',false).then(()=>true)")

    took = [ms for writer in team for ms in writer.apply_ms]
    longest = max(long, default=0)
    checks = {
        "no update lost, none applied twice":
            all(sorted(found) == sorted(line for note, line in applied if note == path) for path, found in lines.items()),
        "each applied change recorded once": recorded == made,
        **({"nobody met a conflict or gave up": conflicts == 0 and not any(writer.given_up for writer in team)}
           if options.append else {"conflicts really happened": conflicts > 0}),
        "answers were really lost": sum(writer.lost for writer in team) > 0,
        "nobody leaves the folder": all(not each["ok"] and each["error"]["code"] == "PERMISSION_DENIED" for each in outside),
        "nothing unexpected": not any(writer.wrong for writer in team),
        "each session counts its writes": writes >= made,
        f"95% of applies within {APPLY_P95_MS} ms": load.percentile(took, 95) <= APPLY_P95_MS,
    }
    if options.window == "visible":
        checks[f"no freeze over {load.LONG_TASK_MS} ms"] = longest <= load.LONG_TASK_MS
    print(json.dumps({
        "obsidian": load.evaluate("require('electron').ipcRenderer.sendSync('version')"),
        "agents": options.agents,
        "transport": options.transport,
        "window": options.window,
        "rounds": run.rounds,
        "applied": made,
        "conflicts": conflicts,
        "given_up": sum(len(writer.given_up) for writer in team),
        "answers_lost": sum(writer.lost for writer in team),
        "apply_ms": {"n": len(took), "p50": round(load.percentile(took, 50)), "p95": round(load.percentile(took, 95)), "max": round(max(took))},
        "long_tasks": {"n": len(long), "max_ms": round(longest)},
        "unexpected": [each for writer in team for each in writer.wrong][:5],
        "checks": checks,
    }, indent=2))
    return 0 if all(checks.values()) else 1
