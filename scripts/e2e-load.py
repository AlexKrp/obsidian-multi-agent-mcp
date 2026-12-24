#!/usr/bin/env python3
"""Load-test the read path of the isolated Obsidian with a team of agents.

Run through `task e2e:load`, never directly: the shell wrapper sources
`scripts/e2e-env.sh`, and that is where the live-vault guard runs.

Agents work in rounds. In each one every agent starts together and does one text
search, two note reads and one links read. The round then waits for the read budget
to refill, so a `rate_limit` partial is evidence about load and not about the
previous round.
"""

from __future__ import annotations

import argparse
import http.client
import json
import math
import os
import pathlib
import subprocess
import sys
import threading
import time
import urllib.parse

NOTES = 2000
FOLDER = "Load"
# Global burst / global refill in src/core/limits.ts: the time an empty bucket needs.
REFILL_SECONDS = 5.0
MIN_ROUNDS = 3
READ_P95_MS = 1000
LONG_TASK_MS = 100

HERE = pathlib.Path(__file__).resolve().parent
PLUGIN = f"app.plugins.plugins[{json.dumps(os.environ['E2E_PLUGIN_ID'])}]"


def evaluate(expression: str) -> object:
    """Evaluate one expression in the isolated renderer and return it as JSON."""
    code = f"(async()=>JSON.stringify({{v:await ({expression})}}))()"
    done = subprocess.run(
        ["sh", str(HERE / "e2e-cli.sh"), "eval", f"code={code}"],
        capture_output=True, text=True, timeout=120,
    )
    start = done.stdout.find("{")
    if done.returncode != 0 or start < 0:
        sys.exit(f"e2e: eval failed: {(done.stdout + done.stderr).strip()[:500]}")
    return json.loads(done.stdout[start:]).get("v")


def note_path(index: int) -> str:
    return f"{FOLDER}/Note {index:04d}.md"


def seed(vault: pathlib.Path) -> None:
    """Write the generated notes once; `task e2e:reset` removes them."""
    (vault / FOLDER).mkdir(exist_ok=True)
    filler = "Plain prose that gives the scanner something to read on every line.\n" * 40
    for index in range(NOTES):
        target = vault / note_path(index)
        if target.exists():
            continue
        links = " ".join(f"[[Note {(index * 7 + step) % NOTES:04d}]]" for step in (1, 2, 3))
        target.write_text(
            f"---\nstatus: active\ntags: [load, group{index % 20}]\n---\n"
            f"# Note {index:04d}\n\nKey item{index:04d}. {links}\n\n## Body\n\n{filler}",
            encoding="utf-8",
        )
    prefix = json.dumps(FOLDER + "/")
    ready = (
        f"app.vault.getMarkdownFiles().filter(f=>f.path.startsWith({prefix})"
        "&&app.metadataCache.getFileCache(f)?.links?.length===3"
        "&&Object.keys(app.metadataCache.resolvedLinks[f.path]??{}).length===3).length"
    )
    for _ in range(120):
        if evaluate(ready) == NOTES:
            return
        time.sleep(1)
    sys.exit("e2e: Obsidian did not index the generated notes in time")


def prepare() -> dict:
    """Start the listener, create one role credential for the team, and watch long tasks."""
    return evaluate(
        """(async()=>{
        const p=%s, load=(window.__load??={});
        load.long=[];
        load.observer?.disconnect();
        load.observer=new PerformanceObserver((l)=>load.long.push(...l.getEntries().map((e)=>e.duration)));
        load.observer.observe({type:'longtask'});
        let status=await p.applyTransportSettings({restEnabled:true});
        for(let i=0;i<50&&status.state==='starting';i++){
            await new Promise((r)=>window.setTimeout(r,100));
            status=p.listenerHandle().status();
        }
        const role=await p.credentials.createRole({label:'load test',role:'reader',neverExpires:false});
        return {...status,failure:status.failure?.message,role:role.credential.id,token:role.token};
        })()""" % PLUGIN
    )


def prove_freezes_are_seen() -> None:
    """Block the renderer on purpose, so an empty long-task list means something."""
    evaluate("(()=>{window.__load.long.length=0;const t=performance.now();while(performance.now()-t<200);return true})()")
    time.sleep(0.5)
    if max(evaluate("window.__load.long"), default=0) < 200:
        sys.exit("e2e: a deliberate 200 ms freeze was not observed, so freezes cannot be measured")


def window_mode() -> str:
    # Not `document.visibilityState`: Obsidian 1.15.1 reports "visible" even when hidden.
    return evaluate(
        "((w)=>w.isMinimized()?'minimized':w.isVisible()?'visible':'hidden')(window.electronWindow)"
    )


def set_window(mode: str, hidden_for: float) -> None:
    """Put the window in the given state, and wait until it has been there long enough.

    The window is left as it is afterwards, so consecutive hidden runs share one hidden period.
    """
    current = window_mode()
    if current != mode:
        shown = "restore" if current == "minimized" else "showInactive"
        call = {"visible": shown, "hidden": "hide", "minimized": "minimize"}[mode]
        evaluate(f"(window.electronWindow.{call}(),window.__load.changed=Date.now(),true)")
        time.sleep(2)
    since = evaluate("(Date.now()-(window.__load.changed??=Date.now()))/1000")
    time.sleep(max(0, hidden_for - since))


def open_session(port: int, role_token: str, name: str) -> str:
    """Exchange the role credential for one agent's own session, as a real client does."""
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=90)
    connection.request("POST", "/v1/sessions", json.dumps({"name": name}), {
        "authorization": f"Bearer {role_token}", "content-type": "application/json",
    })
    response = connection.getresponse()
    payload = json.loads(response.read())
    connection.close()
    if response.status != 201:
        sys.exit(f"e2e: no session was opened: {payload.get('error')}")
    return payload["data"]["token"]


class Agent(threading.Thread):
    def __init__(self, index: int, port: int, token: str, clock: "Clock") -> None:
        super().__init__(daemon=True)
        self.index, self.port, self.token, self.clock = index, port, token, clock
        self.records: list[dict] = []
        self.error: str | None = None

    def call(self, kind: str, method: str, path: str, body: dict | None = None) -> None:
        """One request, retried once after the suggested wait, timed as the agent feels it."""
        started = time.monotonic()
        refused = 0
        for _ in range(2):
            connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=90)
            headers = {"authorization": f"Bearer {self.token}"}
            if body:
                headers["content-type"] = "application/json"
            connection.request(method, path, json.dumps(body) if body else None, headers)
            response = connection.getresponse()
            payload = json.loads(response.read())
            connection.close()
            if response.status != 429:
                break
            refused += 1
            time.sleep(float(response.headers["retry-after-ms"]) / 1000)
        meta = payload.get("meta", {})
        self.records.append({
            "kind": kind,
            "ms": (time.monotonic() - started) * 1000,
            "status": response.status,
            "refused": refused,
            "omitted": sorted({item["reason"] for item in meta.get("omitted", [])}),
            "cache": meta.get("search", {}).get("result_cache"),
        })

    def run(self) -> None:
        try:
            while self.clock.next_round():
                key = self.clock.unique()
                self.call("search", "POST", "/v1/search/text", {
                    "query": f"item{key:04d}", "filters": {"path_prefix": FOLDER + "/"},
                })
                for step in (1, 2):
                    self.call("note", "GET", "/v1/note?path=" + urllib.parse.quote(note_path((key + step) % NOTES)))
                self.call("links", "GET", "/v1/note/links?path=" + urllib.parse.quote(note_path(key)))
        except Exception as error:  # noqa: BLE001 - reported by the main thread, which fails the run
            self.error = f"agent {self.index}: {type(error).__name__}: {error}"
            self.clock.barrier.abort()


class Clock:
    """Starts every round together, after the read budget has refilled."""

    def __init__(self, agents: int, seconds: float) -> None:
        self.rounds, self.running = 0, True
        self.started, self.seconds = time.monotonic(), seconds
        self.barrier = threading.Barrier(agents, action=self.advance)
        self.lock = threading.Lock()
        self.key = int(time.time()) % NOTES

    def advance(self) -> None:
        elapsed = time.monotonic() - self.started
        self.running = self.rounds < MIN_ROUNDS or elapsed + REFILL_SECONDS < self.seconds
        if self.running and self.rounds:
            time.sleep(REFILL_SECONDS)
        self.rounds += self.running

    def next_round(self) -> bool:
        self.barrier.wait()
        return self.running

    def unique(self) -> int:
        with self.lock:
            self.key = (self.key + 1) % NOTES
            return self.key


def percentile(values: list[float], share: float) -> float:
    ordered = sorted(values)
    return ordered[math.ceil(len(ordered) * share / 100) - 1]


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--agents", type=int, default=5)
    parser.add_argument("--window", choices=("visible", "hidden", "minimized"), default="visible")
    parser.add_argument("--hidden-for", type=float, default=0, help="least seconds hidden or minimized before measuring")
    parser.add_argument("--seconds", type=float, default=45, help="when to stop starting new rounds")
    options = parser.parse_args()

    seed(pathlib.Path(os.environ["E2E_VAULT"]))
    status = prepare()
    if status["state"] != "listening":
        sys.exit(f"e2e: the listener did not start: {status}")
    set_window(options.window, options.hidden_for)
    before = window_mode()
    prove_freezes_are_seen()
    evaluate("(window.__load.long.length=0,true)")

    clock = Clock(options.agents, options.seconds)
    team = [
        Agent(index, status["port"], open_session(status["port"], status["token"], f"agent-{index}"), clock)
        for index in range(options.agents)
    ]
    for agent in team:
        agent.start()
    for agent in team:
        agent.join()
    time.sleep(0.5)
    after = evaluate(
        f"({{held:{PLUGIN}.runtime.inFlightScans(),reads:{PLUGIN}.credentials.sessions()"
        f".filter((s)=>s.parentId==={json.dumps(status['role'])}).map((s)=>s.reads),"
        "long:window.__load.long})"
    )
    # Ten chained zero-delay timers: about 13 ms normally, ten seconds or more if throttled.
    timers = evaluate(
        "(async()=>{const t=performance.now();for(let i=0;i<10;i++)"
        "await new Promise((r)=>window.setTimeout(r,0));return performance.now()-t})()"
    )
    windows = {before, window_mode()}
    # Leaves nothing behind in plugin data, and is the last third of the Phase 3 exit check.
    evaluate(f"{PLUGIN}.credentials.revokeRole({json.dumps(status['role'])}).then(()=>true)")
    for agent in team:
        agent.call("revoked", "GET", "/v1/health")

    errors = [agent.error for agent in team if agent.error]
    everything = [record for agent in team for record in agent.records]
    records = [r for r in everything if r["kind"] != "revoked"]
    took = {
        kind: [r["ms"] for r in records if r["kind"] == kind] for kind in ("search", "note", "links")
    }
    if errors or not all(took.values()):
        sys.exit("e2e: run failed: " + "; ".join(errors or ["no requests completed"]))
    refused = [r for r in records if r["refused"]]
    omitted = [f"{r['kind']}:{reason}" for r in records for reason in r["omitted"]]
    longest = max(after["long"], default=0)
    checks = {
        "no deadline cut-off": not any(entry.endswith(":deadline") for entry in omitted),
        f"95% of note reads within {READ_P95_MS} ms": percentile(took["note"], 95) <= READ_P95_MS,
        "every refusal succeeded after its wait": all(r["status"] == 200 for r in records),
        "no slot held at the end": after["held"] == 0,
        "revoking the role ended every session":
            [r["status"] for r in everything if r["kind"] == "revoked"] == [401] * options.agents,
        # A failure of either of these two means the run measured something else.
        "every agent seen as its own session, with its own reads":
            after["reads"] == [sum(r["status"] == 200 for r in agent.records) for agent in team],
        "no cached search, window state unchanged":
            all(r["cache"] != "hit" for r in records) and windows == {options.window},
    }
    if options.window == "visible":
        checks[f"no freeze over {LONG_TASK_MS} ms"] = longest <= LONG_TASK_MS

    print(json.dumps({
        # Asked of the app itself: it can download an update while it is running.
        "obsidian": evaluate("require('electron').ipcRenderer.sendSync('version')"),
        "agents": options.agents,
        "window": options.window,
        "hidden_for_s": options.hidden_for,
        "rounds": clock.rounds,
        "latency_ms": {
            kind: {"n": len(ms), "p50": round(percentile(ms, 50)), "p95": round(percentile(ms, 95)), "max": round(max(ms))}
            for kind, ms in took.items()
        },
        "refused": {kind: sum(r["kind"] == kind for r in refused) for kind in took},
        "omitted": {reason: omitted.count(reason) for reason in sorted(set(omitted))},
        "long_tasks": {"n": len(after["long"]), "max_ms": round(longest)},
        "ten_timers_ms": round(timers),
        "checks": checks,
    }, indent=2))
    return 0 if all(checks.values()) else 1


if __name__ == "__main__":
    sys.exit(main())
