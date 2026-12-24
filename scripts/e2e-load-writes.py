"""The write half of `task e2e:load`: a team changing one note at the same moment.

Run as `task e2e:load -- --writes`. In each round every agent reads the shared note, then all of them plan
and apply together, so nearly every round has a conflict. Each agent adds one line of its own, retries twice
after a conflict, and gives up after that, as docs/write-model.md tells it to. Some answers are thrown away
and asked for again with the same key.

The proof is the note itself: every line that was reported as applied is there once, and no other line is.
"""

from __future__ import annotations

import http.client
import json
import threading
import time
import urllib.parse
import uuid

RETRIES = 2
APPLY_P95_MS = 1000


class Writer(threading.Thread):
    def __init__(self, load, index: int, port: int, token: str, run: "Run") -> None:
        super().__init__(daemon=True)
        self.load, self.index, self.port, self.run_, self.token = load, index, port, run, token
        self.applied: list[tuple[str, str]] = []
        self.given_up: list[str] = []
        self.conflicts = self.lost = 0
        self.apply_ms: list[float] = []
        self.wrong: list[str] = []

    def call(self, method: str, path: str, body: dict | None = None) -> tuple[int, dict]:
        for _ in range(6):
            status, payload = self.load.request(self.port, self.token, method, path, body)
            if status != 429:
                break
            time.sleep(payload["error"]["recovery"]["parameters"]["retry_after_ms"] / 1000)
        return status, payload

    def lose_reply(self, body: dict) -> None:
        """Send an apply and hang up without reading the answer."""
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=30)
        connection.request("POST", "/v1/changes/apply", json.dumps(body), {
            "authorization": f"Bearer {self.token}", "content-type": "application/json",
        })
        connection.close()
        self.lost += 1

    def add(self, note: str, line: str, together: bool, lose: bool) -> None:
        key = str(uuid.uuid4())
        for attempt in range(1 + RETRIES):
            status, read = self.call("GET", f"/v1/revision?{urllib.parse.urlencode({'path': note})}")
            if together and attempt == 0:
                self.run_.barrier.wait()
            status, plan = self.call("POST", "/v1/changes/plan", {
                "path": note, "expected_revision": read["data"]["revision"],
                "operation": {"type": "append_to_section", "content": line},
            })
            if status == 200:
                body = {"change_id": plan["data"]["change_id"], "idempotency_key": key}
                if lose:
                    self.lose_reply(body)
                started = time.monotonic()
                status, answer = self.call("POST", "/v1/changes/apply", body)
                self.apply_ms.append((time.monotonic() - started) * 1000)
                if status == 200:
                    again = self.call("POST", "/v1/changes/apply", body)[1]
                    if again.get("data") != answer["data"] or not again["meta"]["warnings"]:
                        self.wrong.append(f"a repeated key answered differently: {again}")
                    self.applied.append((note, line))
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
    def __init__(self, agents: int, seconds: float) -> None:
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
    status = load.prepare("writer")
    if status["state"] != "listening":
        raise SystemExit(f"e2e: the listener did not start: {status}")
    load.set_window(options.window, options.hidden_for)
    load.prove_freezes_are_seen()
    load.evaluate("(window.__load.long.length=0,true)")

    run = Run(options.agents, options.seconds)
    tokens = [load.Client("rest", status["port"], status["token"], f"writer-{i}").token for i in range(options.agents)]
    team = [Writer(load, index, status["port"], token, run) for index, token in enumerate(tokens)]
    for note in [run.shared, *(run.own(index) for index in range(options.agents))]:
        plan = team[0].call("POST", "/v1/changes/plan", {
            "path": note, "expected_revision": None, "operation": {"type": "create_file", "content": "# Log\n"},
        })[1]
        team[0].call("POST", "/v1/changes/apply", {"change_id": plan["data"]["change_id"], "idempotency_key": note})
    for writer in team:
        writer.start()
    for writer in team:
        writer.join()

    time.sleep(0.5)
    long = load.evaluate("window.__load.long")
    # From the disk, not through the API that is being tested.
    lines = {
        note: load.evaluate(f"app.vault.adapter.read({json.dumps(note)})").splitlines()[1:]
        for note in {run.shared, *(run.own(index) for index in range(options.agents))}
    }
    applied = [each for writer in team for each in writer.applied]
    conflicts = sum(writer.conflicts for writer in team)
    recorded = load.evaluate(
        f"{load.PLUGIN}.changes.recent(1e9).filter(({{record:r}})=>r.outcome==='applied'"
        f"&&r.operation==='append_to_section'&&r.path.startsWith({json.dumps(run.folder + '/')})).length"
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
        "each applied change recorded once": recorded == len(applied),
        "conflicts really happened": conflicts > 0,
        "answers were really lost": sum(writer.lost for writer in team) > 0,
        "nothing unexpected": not any(writer.wrong for writer in team),
        "each session counts its writes": writes >= len(applied),
        f"95% of applies within {APPLY_P95_MS} ms": load.percentile(took, 95) <= APPLY_P95_MS,
    }
    if options.window == "visible":
        checks[f"no freeze over {load.LONG_TASK_MS} ms"] = longest <= load.LONG_TASK_MS
    print(json.dumps({
        "obsidian": load.evaluate("require('electron').ipcRenderer.sendSync('version')"),
        "agents": options.agents,
        "window": options.window,
        "rounds": run.rounds,
        "applied": len(applied),
        "conflicts": conflicts,
        "given_up": sum(len(writer.given_up) for writer in team),
        "answers_lost": sum(writer.lost for writer in team),
        "apply_ms": {"n": len(took), "p50": round(load.percentile(took, 50)), "p95": round(load.percentile(took, 95)), "max": round(max(took))},
        "long_tasks": {"n": len(long), "max_ms": round(longest)},
        "unexpected": [each for writer in team for each in writer.wrong][:5],
        "checks": checks,
    }, indent=2))
    return 0 if all(checks.values()) else 1
