#!/usr/bin/env python3
"""Ask the isolated Obsidian questions with known answers about the seed notes.

Run through `task e2e:check`, never directly: the shell wrapper sources
`scripts/e2e-env.sh`, and that is where the live-vault guard runs.

It covers what the unit tests cannot: they run against a stand-in for Obsidian, so a
wrong belief about what Obsidian keeps in its index is wrong in the test as well.
"""

from __future__ import annotations

import importlib
import json
import sys

load = importlib.import_module("e2e-load")

SEED = ["Alpha Note.md", "Beta Note.md", "Café.md", "Notes/Nested.md", "README.md"]
NOTES = [path for path in SEED if path != "README.md"]


def main() -> int:
    found = load.evaluate("app.vault.getMarkdownFiles().map((f)=>f.path).sort()")
    if found != SEED:
        sys.exit(f"e2e: expected only the seed notes, found {len(found)}; run task e2e:reset first")
    settings = f"{load.PLUGIN}.settings"
    before = load.evaluate(f"({{restEnabled:{settings}.restEnabled,mcpEnabled:{settings}.mcpEnabled}})")
    status = load.prepare()
    try:
        if status["state"] != "listening":
            sys.exit(f"e2e: the listener did not start: {status}")
        failed = ask(load.Client("mcp", status["port"], status["token"], "check"))
    finally:
        load.evaluate(f"{load.PLUGIN}.credentials.revokeRole({json.dumps(status['role'])}).then(()=>true)")
        load.evaluate(f"{load.PLUGIN}.applyTransportSettings({json.dumps(before)}).then(()=>true)")
    print(json.dumps({
        "obsidian": load.evaluate("require('electron').ipcRenderer.sendSync('version')"),
        "failed": failed,
    }, indent=2, ensure_ascii=False))
    return 1 if failed else 0


def ask(client: load.Client) -> list[str]:
    failed: list[str] = []

    def expect(question: str, actual: object, wanted: object) -> None:
        good = actual == wanted
        print(f"{'ok  ' if good else 'FAIL'} {question}" + ("" if good else f": wanted {wanted}, got {actual}"))
        if not good:
            failed.append(question)

    def data(tool: str, **arguments: object) -> dict:
        payload = client.call(tool, arguments)[1]
        return payload.get("data") or payload["error"]

    def paths(tool: str, **arguments: object) -> list[str]:
        answer = data(tool, **arguments)
        return sorted(item["path"] for item in answer["results"]) if "results" in answer else answer["code"]

    expect("a tag set in the properties", paths("search_metadata", tags=["fixture"]), SEED)
    expect("a tag on one note", paths("search_metadata", tags=["alpha"]), ["Alpha Note.md"])
    expect("a tag nothing has", paths("search_metadata", tags=["nothing"]), [])
    expect("a property", paths("search_metadata", property={"name": "type", "equals": "note"}), NOTES)
    expect("text within a tag",
           paths("search_text", query="fixture", filters={"tags": ["beta"]}), ["Beta Note.md"])
    expect("a folder, by properties", paths("search_metadata", path_prefix="Notes"), ["Notes/Nested.md"])
    counted = client.call("search_metadata", {"max_results": 1})[1]
    expect("how many notes there are", counted["meta"]["scan"]["files_matched"], len(SEED))
    # Both spellings, and none: the heading in Café.md is composed, its file name is not.
    for query in ("Caf\u00e9 heading", "Cafe\u0301 heading", "cafe heading"):
        expect(f"text with an accent, {ascii(query)}", paths("search_text", query=query), ["Café.md"])
    expect("a folder", paths("search_text", query="prefix", filters={"path_prefix": "Notes"}), ["Notes/Nested.md"])
    expect("part of a folder name", paths("search_text", query="prefix", filters={"path_prefix": "Note"}), [])
    expect("a path with a decomposed accent", data("read_note", path="Cafe\u0301.md").get("path"), "Café.md")
    note = data("read_note", path="Alpha Note.md")
    expect("a note's properties", note.get("properties"), {"type": "note", "tags": ["fixture", "alpha"]})
    expect("a note's headings", [heading["text"] for heading in note.get("headings", [])], ["Alpha Note"])
    expect("a link, seen from its target",
           [link["source"] for link in data("read_note_links", path="Beta Note.md", direction="in").get("inbound", [])],
           ["Alpha Note.md"])
    hint = data("read_note", path="Old folder/Alpha Note.md")["recovery"]
    expect("a missing note, found by following the hint",
           "Alpha Note.md" in paths(hint["tool"], **hint["parameters"]), True)
    return failed


if __name__ == "__main__":
    sys.exit(main())
