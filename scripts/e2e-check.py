#!/usr/bin/env python3
"""Ask the isolated Obsidian questions with known answers about the seed notes.

Run through `task e2e:check`, never directly: the shell wrapper sources
`scripts/e2e-env.sh`, and that is where the live-vault guard runs.

It covers what the unit tests cannot: they run against a stand-in for Obsidian, so a
wrong belief about what Obsidian keeps in its index is wrong in the test as well.
"""

from __future__ import annotations

import hashlib
import importlib
import json
import sys
import urllib.parse

load = importlib.import_module("e2e-load")

SEED = ["Alpha Note.md", "Beta Note.md", "Café.md", "Notes/Nested.md", "README.md"]
NOTES = [path for path in SEED if path != "README.md"]


FENCE = "```"
# What can stand in a section and hide, or look like, a heading.
ODD = [
    f"- {FENCE}bash\n  # c\n  {FENCE}", f"- [ ] {FENCE}\n  # c\n  {FENCE}", f"1. {FENCE}\n   # c\n   {FENCE}",
    f"- a\n  - {FENCE}\n    # c\n    {FENCE}", f"- {FENCE}\necho\n{FENCE}", f"~~~\n{FENCE}\n# c\n~~~",
    f"1. x\n\n    {FENCE}\n    # c\n    {FENCE}", f"\t{FENCE}\n\t# c\n\t{FENCE}", f"> {FENCE}\n> # c\n> {FENCE}",
    "Under\n===", "Under\n---", "- a\n---", "> q\n---", "text\n\n---", "| a |\n| - |\n| 1 |", "x\n***",
    "<!--\n# c\n-->", "%%\n# c\n%%", "$$\n# c\n$$", "5$$\n# c", "<div>\n# c\n</div>", "<pre>\n\n# c\n</pre>",
    "text <div>\n# c", "`a\n# c`", "> # c", "    # c", "* # c", "#tag", "a `<!--` b",
]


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
        failed += look(load.Client("mcp", status["port"], status["token"], "check"))
        failed += change(status["port"])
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


def look(client: load.Client) -> list[str]:
    """Folders, labels, the daily note, and open tabs, as Obsidian itself sees them."""
    failed: list[str] = []
    features = load.evaluate(f"{load.PLUGIN}.settings.features")
    daily = "app.internalPlugins.plugins['daily-notes']"
    before = load.evaluate(f"({{on:{daily}.enabled,options:{daily}.instance.options??null}})")

    def expect(question: str, actual: object, wanted: object) -> None:
        good = actual == wanted
        print(f"{'ok  ' if good else 'FAIL'} {question}" + ("" if good else f": wanted {wanted}, got {actual}"))
        if not good:
            failed.append(question)

    def data(tool: str, **arguments: object) -> dict:
        payload = client.call(tool, arguments)[1]
        return payload.get("data") or payload["error"]

    def set_daily(on: bool, options: object) -> None:
        load.evaluate(f"(async()=>{{await {daily}.{'enable' if on else 'disable'}(false);"
                      f"{daily}.instance.options={json.dumps(options)};return true}})()")

    try:
        top = data("list_folder")["entries"]
        expect("the top of the vault", [entry["path"] for entry in top],
               ["Notes", "Alpha Note.md", "Beta Note.md", "Café.md", "README.md"])
        expect("the size of a file", top[1]["size"], load.evaluate("app.vault.getFileByPath('Alpha Note.md').stat.size"))
        expect("inside a folder", [entry["path"] for entry in data("list_folder", path="Notes")["entries"]], ["Notes/Nested.md"])
        expect("tags in use", data("list_tags")["results"][0], {"name": "#fixture", "notes": len(SEED)})
        expect("property names in use", [found["name"] for found in data("list_properties")["results"]], ["tags", "type"])

        set_daily(True, None)
        today = load.evaluate("window.moment().format('YYYY-MM-DD')")
        expect("today's note, with nothing set", data("find_daily_note"),
               {"date": today, "path": f"{today}.md", "exists": False, "template_path": None})
        set_daily(True, {"folder": "Notes", "format": "[Nes]YY", "template": "README"})
        expect("a daily note, with everything set", data("find_daily_note", date="2026-12-24"),
               {"date": "2026-12-24", "path": "Notes/Nes26.md", "exists": False, "template_path": "README.md"})
        set_daily(False, None)
        expect("a daily note, with the plugin off", data("find_daily_note")["code"], "INTEGRATION_UNAVAILABLE")

        load.evaluate(f"{load.PLUGIN}.setFeatureEnabled('workspace',false).then(()=>true)")
        expect("open notes, switched off", data("read_workspace")["code"], "FEATURE_DISABLED")
        load.evaluate(f"{load.PLUGIN}.setFeatureEnabled('workspace',true).then(()=>true)")
        load.evaluate("(()=>{app.workspace.detachLeavesOfType('markdown');return true})()")
        for path in ("Beta Note.md", "Café.md", "Beta Note.md"):
            expect(f"open {ascii(path)}", data("open_note", path=path), {"path": path})
        expect("what is open", data("read_workspace"), {"active": "Beta Note.md", "open": ["Beta Note.md", "Café.md"]})
        expect("one tab for each", load.evaluate("app.workspace.getLeavesOfType('markdown').length"), 2)
    finally:
        load.evaluate("(()=>{app.workspace.detachLeavesOfType('markdown');return true})()")
        set_daily(before["on"], before["options"])
        if "workspace" not in features:
            load.evaluate(f"{load.PLUGIN}.setFeatureEnabled('workspace',false).then(()=>true)")
    return failed


def change(port: int) -> list[str]:
    """Change notes for real, undo each change, and leave the vault as it was."""
    failed: list[str] = []
    features = load.evaluate(f"{load.PLUGIN}.settings.features")
    writer = load.prepare("writer")
    token = load.Client("rest", port, writer["token"], "check writes").token

    def expect(question: str, actual: object, wanted: object) -> None:
        good = actual == wanted
        print(f"{'ok  ' if good else 'FAIL'} {question}" + ("" if good else f": wanted {wanted!r}, got {actual!r}"))
        if not good:
            failed.append(question)

    def disk(path: str) -> str | None:
        name = json.dumps(path)
        # Read as bytes, because Obsidian's own read hides a byte order mark.
        return load.evaluate(
            f"app.vault.adapter.exists({name},true).then((there)=>there?app.vault.adapter.readBinary({name})"
            ".then((bytes)=>new TextDecoder('utf-8',{ignoreBOM:true}).decode(bytes)):null)"
        )

    def post(step: str, body: dict) -> dict:
        return load.request(port, token, "POST", f"/v1/changes/{step}", body)[1]

    def answer(payload: dict) -> str:
        return "ok" if payload["ok"] else payload["error"]["code"]

    def plan(path: str, operation: dict, create: bool = False) -> dict:
        query = urllib.parse.urlencode({"path": path})
        revision = None if create else load.request(port, token, "GET", f"/v1/revision?{query}", None)[1]["data"]["revision"]
        return post("plan", {"path": path, "expected_revision": revision, "operation": operation})

    def there_and_back(what: str, path: str, operation: dict, wanted: dict, create: bool = False) -> None:
        before = {name: disk(name) for name in wanted}
        planned = plan(path, operation, create)
        if not planned["ok"]:
            return expect(f"{what}: planned", planned["error"], "ok")
        change_id = planned["data"]["change_id"]
        for attempt in ("applied", "applied again with the same key"):
            expect(f"{what}: {attempt}", answer(post("apply", {"change_id": change_id, "idempotency_key": what})), "ok")
            expect(f"{what}: on disk", {name: disk(name) for name in wanted}, wanted)
        expect(f"{what}: undone", answer(post("undo", {"change_id": change_id, "idempotency_key": f"undo {what}"})), "ok")
        expect(f"{what}: as before", {name: disk(name) for name in wanted}, before)

    alpha, marked = disk("Alpha Note.md") or "", "Marked.md"
    windows = "\ufeff# Marked\r\none\r\n"
    try:
        for feature in ("changes", "delete"):
            load.evaluate(f"{load.PLUGIN}.setFeatureEnabled('{feature}',true).then(()=>true)")
        load.evaluate(f"app.vault.create({json.dumps(marked)},{json.dumps(windows)}).then(()=>true)")
        there_and_back("add a line", "Alpha Note.md", {"type": "append_to_section", "content": "added"},
                       {"Alpha Note.md": alpha.rstrip("\n") + "\nadded\n"})
        there_and_back("a byte order mark and Windows line endings", marked,
                       {"type": "append_to_section", "heading": ["Marked"], "content": "two\nthree"},
                       {marked: windows + "two\r\nthree\r\n"})
        there_and_back("create a note in new folders", "New/Deep/Note.md", {"type": "create_file", "content": "new\n"},
                       {"New/Deep/Note.md": "new\n"}, create=True)
        there_and_back("move a note", "Alpha Note.md", {"type": "move_file", "to_path": "New/Moved.md"},
                       {"Alpha Note.md": None, "New/Moved.md": alpha})
        there_and_back("change letter case only", "Alpha Note.md", {"type": "move_file", "to_path": "alpha note.md"},
                       {"Alpha Note.md": None, "alpha note.md": alpha})
        there_and_back("delete a note", "Alpha Note.md", {"type": "delete_file"}, {"Alpha Note.md": None})

        taken = plan("ALPHA NOTE.md", {"type": "create_file", "content": "x"}, create=True)
        expect("a name taken in other letter case",
               answer(post("apply", {"change_id": taken["data"]["change_id"], "idempotency_key": "case"})), "REVISION_CONFLICT")
        stale = plan("Alpha Note.md", {"type": "append_to_section", "content": "late"})
        load.evaluate("app.vault.process(app.vault.getFileByPath('Alpha Note.md'),(text)=>text+'by hand').then(()=>true)")
        expect("a note edited in Obsidian after the plan",
               answer(post("apply", {"change_id": stale["data"]["change_id"], "idempotency_key": "stale"})), "REVISION_CONFLICT")
        expect("that edit is kept", disk("Alpha Note.md"), alpha + "by hand")
        where, notes = "New/Odd", [f"# A\n{block}\n\n# B\nkeep\n" for block in ODD]
        headings = load.evaluate(
            f"(async()=>{{const notes={json.dumps(notes)},found=[];await app.vault.createFolder('{where}');"
            f"for(const [i,text] of notes.entries()){{const f=await app.vault.create(`{where}/${{i}}.md`,text);"
            "for(let n=0;n<200&&!app.metadataCache.getFileCache(f)?.sections;n++)await new Promise((r)=>window.setTimeout(r,25));"
            "found.push((app.metadataCache.getFileCache(f)?.headings??[]).map((h)=>[h.level,h.position.start.offset]))}return found})()"
        )
        differ, same = [], 0
        for index, (text, found) in enumerate(zip(notes, headings)):
            # Where Obsidian itself sees the next heading of the same level.
            end = next((offset for level, offset in found[1:] if level == 1), len(text))
            planned = plan(f"{where}/{index}.md", {"type": "replace_section", "heading": ["A"], "content": "NEW"})
            wanted = "# A\nNEW" + text[len(text[:end].rstrip()):]
            if planned["ok"]:
                right = planned["data"]["new_revision"] == "sha256:" + hashlib.sha256(wanted.encode()).hexdigest()
                same += right
                differ += [] if right else [ODD[index]]
            elif planned["error"]["code"] != "INVALID_ARGUMENT":
                differ.append(planned["error"])
        expect("a section ends where Obsidian says, or the edit is refused", differ, [])
        expect("most odd sections are not refused", same > len(ODD) / 2, True)
        expect("the history is outside the vault",
               load.evaluate("app.vault.adapter.list('/').then((all)=>all.files.concat(all.folders).filter((n)=>/journal|content/.test(n)))"), [])
    finally:
        load.evaluate(f"app.vault.process(app.vault.getFileByPath('Alpha Note.md'),()=>{json.dumps(alpha)}).then(()=>true)")
        load.evaluate(
            f"(async()=>{{for(const p of [{json.dumps(marked)},'New']){{const f=app.vault.getAbstractFileByPath(p);"
            "if(f)await app.vault.delete(f,true)}return true})()"
        )
        for feature in ("changes", "delete"):
            if feature not in features:
                load.evaluate(f"{load.PLUGIN}.setFeatureEnabled('{feature}',false).then(()=>true)")
        load.evaluate(f"{load.PLUGIN}.credentials.revokeRole({json.dumps(writer['role'])}).then(()=>true)")
    return failed


if __name__ == "__main__":
    sys.exit(main())
