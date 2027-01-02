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
import pathlib
import sys
import time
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

# Ways to write a link, or something like one. The name says what it is, for the output.
TEXT_LINKS = {
    "percent": "[t](Beta%20Note.md)", "percent, no extension": "[t](Beta%20Note)", "percent slash": "[t](Notes%2FNested.md)",
    "no-break space": "[[Beta\u00a0Note]] [t](Beta%C2%A0Note.md)",
    "percent accent": "[t](Caf%C3%A9.md)", "relative": "[t](./Beta%20Note.md)", "fragment": "[t](Beta%20Note.md#Part%20one)",
    "angle brackets": "[t](<Beta Note.md>)", "angle brackets, fragment": "[t](<Beta Note.md#Part>)",
    "angle brackets, title": '[t](<Beta Note.md> "x")', "title": '[t](Beta%20Note.md "x")', "single quotes": "[t](README.md 'x')",
    "percent, single quotes": "[t](Beta%20Note.md 'x')", "a bad percent": "[t](100%.md)", "missing, percent": "[t](No%20Such.md)",
    "missing": "[[No Such]]", "web address": "[t](https://example.com/a%20b)", "embed": "![[Beta Note]] ![t](Beta%20Note.md)",
    "pipe in a table": "| a | b |\n| - | - |\n| [[Beta Note\\|x]] | [[Beta Note#Part\\|y]] |", "escaped pipe": "x [[Beta Note\\|x]]",
    "percent in a wikilink": "[[Beta%20Note]] [[100%]]", "code": "`[[Beta Note]]`\n\n```\n[[Beta Note]]\n```",
}
PROPERTY_LINKS = {
    "wikilink": 'a: "[[Beta Note]]"', "alias": 'a: "[[Beta Note|x]]"', "heading": 'a: "[[Beta Note#Part]]"',
    "escaped pipe": "a: '[[Beta Note\\|x]]'", "spaces in the brackets": 'a: "[[ Beta Note ]]"', "markdown": 'a: "[t](README.md)"',
    "percent": 'a: "[t](Beta%20Note.md#Part)"', "angle brackets": 'a: "[t](<Beta Note.md>)"', "title": "a: '[t](Beta%20Note.md \"x\")'",
    "a bad percent": 'a: "[t](100%.md)"', "missing": 'a: ["[[No Such]]", "[[No Such 2]]"]', "missing, percent": 'a: "[t](No%20Such.md)"', "web address": 'a: "[t](https://example.com)"',
    "list": 'a:\n  - "[[Beta Note]]"\n  - "[[README]]"', "list in a list": 'a: [["[[Beta Note]]"]]', "nested": 'a:\n  b:\n    c: "[[Beta Note]]"',
    "folded": "a: >-\n  [[Beta Note]]", "folded, line break kept": "a: >\n  [[Beta Note]]", "tags": 'tags: ["[[Beta Note]]"]', "aliases": 'aliases: ["[[Beta Note]]"]',
    "inside a text": 'a: "see [[Beta Note]]"', "space around": 'a: " [[Beta Note]] "', "embed": 'a: "![[Beta Note]]"',
    "as a name": '"[[Beta Note]]": 1', "no quotes": "a: [[Beta Note]]", "broken YAML": 'a: "[[Beta Note]]"\nb: [',
}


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
        failed += links(load.Client("mcp", status["port"], status["token"], "check"))
        failed += change(status["port"])
        failed += borrow(status["port"])
        failed += dataview(status["port"])
        failed += delegate(status["port"])
        failed += logged(status)
        failed += background()
    finally:
        load.evaluate(f"{load.PLUGIN}.credentials.revokeRole({json.dumps(status['role'])}).then(()=>true)")
        load.evaluate(f"{load.PLUGIN}.applyTransportSettings({json.dumps(before)}).then(()=>true)")
    print(json.dumps({
        "obsidian": load.evaluate("require('electron').ipcRenderer.sendSync('version')"),
        "failed": failed,
    }, indent=2, ensure_ascii=False))
    return 1 if failed else 0


def background() -> list[str]:
    """Electron keeps the window fast out of sight while the server is on, and only then."""
    failed: list[str] = []
    before = load.evaluate(f"{load.PLUGIN}.settings.backgroundSpeed")
    option = "window.electron.remote.app.commandLine.hasSwitch('disable-renderer-backgrounding')"
    for question, on, switch, wanted in (
        ("fast in the background", True, True, True),
        ("with its switch off", True, False, False),
        ("with the server off", False, True, False),
        ("as it was", True, before, before),
    ):
        load.evaluate(f"(async()=>{{const p={load.PLUGIN};p.settings={{...p.settings,backgroundSpeed:{json.dumps(switch)}}};"
                      f"await p.applyTransportSettings({{restEnabled:{json.dumps(on)},mcpEnabled:{json.dumps(on)}}});return true}})()")
        actual = load.evaluate(option)
        print(f"{'ok  ' if actual is wanted else 'FAIL'} {question}" + ("" if actual is wanted else f": wanted {wanted}, got {actual}"))
        if actual is not wanted:
            failed.append(question)
    return failed


def logged(status: dict) -> list[str]:
    """Every request leaves one line in the request log, and no line holds a token."""
    rest, mcp = (load.Client(way, status["port"], status["token"], "log check") for way in ("rest", "mcp"))
    note = "/v1/note?" + urllib.parse.urlencode({"path": "Beta Note.md"})
    sent = {
        "a read": (load.request(rest.port, rest.token, "GET", note, None), [200, None, "read_note", "Beta Note.md"]),
        "a missing note": (load.request(rest.port, rest.token, "GET", "/v1/note?path=No.md", None), [404, "NOTE_NOT_FOUND", "read_note", "No.md"]),
        "a wrong request": (load.request(rest.port, rest.token, "GET", "/v1/note", None), [400, "INVALID_ARGUMENT", "read_note", None]),
        "an unknown address": (load.request(rest.port, rest.token, "GET", "/v1/nothing", None), [404, "OPERATION_NOT_FOUND", "GET /v1/nothing", None]),
        "a tool call": (mcp.call("read_note", {"path": "Beta Note.md"}), [200, None, "read_note", "Beta Note.md"]),
    }
    folder = pathlib.Path(load.evaluate(f"{load.PLUGIN}.requestLog.flush().then(()=>{load.PLUGIN}.requestLog.folder)"))
    text = "".join(path.read_text("utf-8") for path in sorted(folder.glob("api-*.jsonl")))
    lines = [json.loads(line) for line in text.splitlines()]
    failed = []
    for what, ((_, answer), wanted) in sent.items():
        found = [
            [line["status"], line["code"], line["operation"], line["path"]]
            for line in lines if line.get("request_id") == answer["meta"]["request_id"]
        ]
        good = found == [wanted]
        print(f"{'ok  ' if good else 'FAIL'} the request log has one line for {what}" + ("" if good else f": wanted {wanted}, got {found}"))
        failed += [] if good else [what]
    clean = status["token"] not in text and rest.token not in text
    private = folder.stat().st_mode & 0o777 == 0o700
    for what, good in {"no token is in the request log": clean, "only the user can read the request log": private}.items():
        print(f"{'ok  ' if good else 'FAIL'} {what}")
        failed += [] if good else [what]
    return failed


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
    # The file name of Café.md is decomposed.
    for name in ("caf\u00e9", "cafe\u0301", "CAFE", "Cafe.md"):
        expect(f"a file name, {ascii(name)}", paths("search_metadata", name=name), ["Café.md"])
    expect("a file name in a folder", paths("search_metadata", name="nest", path_prefix="Notes"), ["Notes/Nested.md"])
    expect("a folder is not a file name", paths("search_metadata", name="notes"), [])
    counted = client.call("search_metadata", {"max_results": 1})[1]
    expect("how many notes there are", counted["meta"]["scan"]["files_matched"], len(SEED))
    # Both spellings, and none: the heading in Café.md is composed, its file name is not.
    for query in ("Caf\u00e9 heading", "Cafe\u0301 heading", "cafe heading"):
        expect(f"text with an accent, {ascii(query)}", paths("search_text", query=query), ["Café.md"])
    expect("a phrase over a line break", paths("search_text", query='"combining acute accent"'), ["Café.md"])
    expect("a phrase the wrong way round", paths("search_text", query='"acute combining"'), [])
    expect("a folder", paths("search_text", query="prefix", filters={"path_prefix": "Notes"}), ["Notes/Nested.md"])
    expect("part of a folder name", paths("search_text", query="prefix", filters={"path_prefix": "Note"}), [])
    expect("a path with a decomposed accent", data("read_note", path="Cafe\u0301.md").get("path"), "Café.md")
    cut = client.call("read_note", {"path": "README.md", "max_response_bytes": 400})[1]
    rest = client.call("read_note", {"path": "README.md", "content_from": cut["data"]["content_range"]["to"]})[1]
    expect("a long note starts with its first part", cut["meta"]["truncated"], True)
    expect("the parts make the whole note", cut["data"]["content"] + rest["data"]["content"],
           data("read_note", path="README.md")["content"])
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


def links(client: load.Client) -> list[str]:
    """Our own reading of links against Obsidian's index, which nothing else compares."""
    failed: list[str] = []
    cases = {f"in the text, {name}": text for name, text in TEXT_LINKS.items()}
    cases |= {f"in a property, {name}": f"---\n{yaml}\n---" for name, yaml in PROPERTY_LINKS.items()}
    cases["in a property, CRLF"] = '---\r\na: "[[Beta Note]]"\r\n---\r\n'
    cases["in two properties and the text"] = '---\na: "[[Beta Note]]"\nb: ["[[Beta Note|x]]"]\n---\n[[Beta Note]]'
    notes = {f"zz link {number}.md": text for number, text in enumerate(cases.values())}
    table = "app.metadataCache.resolvedLinks"
    try:
        # A note is in the table once its links are looked up.
        indexed = load.evaluate(
            f"(async()=>{{const n={json.dumps(notes)};for(const p in n)await app.vault.create(p,n[p]+'\\n');"
            f"for(let i=0;i<100&&!Object.keys(n).every((p)=>{table}[p]);i++)await sleep(100);await sleep(500);"
            f"return Object.fromEntries(Object.keys(n).map((p)=>[p,[{table}[p],app.metadataCache.unresolvedLinks[p]]]))}})()")
        for what, path in zip(cases, notes):
            answer = client.call("read_note_links", {"path": path})[1]["data"]
            ours = [{link["target"]: link["link_count"] for link in answer["outbound"]}, len(answer["unresolved"])]
            wanted = [indexed[path][0], len(indexed[path][1])]
            good = ours == wanted
            print(f"{'ok  ' if good else 'FAIL'} a link {what}" + ("" if good else f": Obsidian has {indexed[path]}, got {answer['outbound']} and {answer['unresolved']}"))
            failed += [] if good else [f"a link {what}"]
    finally:
        load.evaluate(f"(async()=>{{for(const p of {json.dumps(list(notes))}){{const f=app.vault.getFileByPath(p);if(f)await app.vault.delete(f)}}return true}})()")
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
        if operation["type"] in ("create_file", "delete_file"):
            expect(f"{what}: no text in the plan", planned["data"]["diff"], None)
        for attempt, key in (("applied", what), ("applied again with the same key", what), ("applied again with another key", f"other {what}")):
            expect(f"{what}: {attempt}", answer(post("apply", {"change_id": change_id, "idempotency_key": key})), "ok")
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
        there_and_back("several edits", "Alpha Note.md", {"type": "edit_note", "edits": [
            {"type": "set_properties", "properties": {"status": "active"}},
            {"type": "insert_after", "heading": ["Alpha Note"], "content": "## Log"},
            {"type": "append_to_section", "heading": ["Log"], "content": "- added"},
        ]}, {"Alpha Note.md": alpha.replace("\n---\n", "\nstatus: active\n---\n", 1).rstrip("\n") + "\n## Log\n- added\n"})
        there_and_back("a byte order mark and Windows line endings", marked,
                       {"type": "append_to_section", "heading": ["Marked"], "content": "two\nthree"},
                       {marked: windows + "two\r\nthree\r\n"})
        gapped = "\ufeff# Marked\r\none\r\n\r\n## Next\r\ntwo\r\n"
        load.evaluate(f"app.vault.modify(app.vault.getFileByPath({json.dumps(marked)}),{json.dumps(gapped)}).then(()=>true)")
        there_and_back("text above a heading keeps the blank line", marked,
                       {"type": "insert_before", "heading": ["Next"], "content": "## New\nx"},
                       {marked: gapped.replace("## Next", "## New\r\nx\r\n\r\n## Next")})
        load.evaluate(f"app.vault.modify(app.vault.getFileByPath({json.dumps(marked)}),{json.dumps(windows)}).then(()=>true)")
        there_and_back("create a note in new folders", "New/Deep/Note.md", {"type": "create_file", "content": "new\n"},
                       {"New/Deep/Note.md": "new\n"}, create=True)
        there_and_back("move a note", "Alpha Note.md", {"type": "move_file", "to_path": "New/Moved.md"},
                       {"Alpha Note.md": None, "New/Moved.md": alpha})
        there_and_back("change letter case only", "Alpha Note.md", {"type": "move_file", "to_path": "alpha note.md"},
                       {"Alpha Note.md": None, "alpha note.md": alpha})
        there_and_back("delete a note", "Alpha Note.md", {"type": "delete_file"}, {"Alpha Note.md": None})

        # As an agent does it: one section, then one step.
        agent = load.Client("mcp", port, writer["token"], "check steps")
        typed = "---\nhash: 85310e5\nday: 2026-12-27\nyes: yes\nodd: 010\nmany: [1e3, 1.5]\nset: !!set {x}\n---\ntext\n"
        load.evaluate(f"app.vault.create('Typed.md',{json.dumps(typed)}).then(()=>true)")
        read = agent.call("read_note", {"path": "Typed.md"})[1]
        expect("properties, with Obsidian's own YAML", (read["data"]["properties"], read["data"].get("warnings", [])), (
            {"hash": "85310e5", "day": "2026-12-27", "yes": "yes", "odd": 10, "many": ["1e3", 1.5], "set": {"x": None}}, []))
        there_and_back("properties that need quotes", "Typed.md", {"type": "set_properties", "properties": {
            "hash": "12e7", "day": "true", "odd": "a: b", "many": None}},
            {"Typed.md": typed.replace("85310e5", '"12e7"').replace("2026-12-27", '"true"').replace("010", '"a: b"').replace("many: [1e3, 1.5]", "many:")})
        load.evaluate("app.vault.delete(app.vault.getFileByPath('Typed.md')).then(()=>true)")

        # One property in two notes, its accent stored as one character and as two.
        one, two = "Caf\u00e9", "Cafe\u0301"
        for name, key in (("One.md", one), ("Two.md", two)):
            load.evaluate(f"app.vault.create({json.dumps(name)},{json.dumps(f'---{chr(10)}{key}: same{chr(10)}---{chr(10)}text{chr(10)}')}).then(()=>true)")
        expect("both are in Obsidian's index", load.evaluate(
            "(async()=>{for(let n=0;n<40;n++){if(['One.md','Two.md'].every((p)=>app.metadataCache.getCache(p)?.frontmatter))return true;"
            "await new Promise((r)=>window.setTimeout(r,250))}return false})()"), True)
        listed = {ascii(each["name"]): each["notes"] for each in agent.call("list_properties", {})[1]["data"]["results"]}
        expect("an accented property name is listed once, for both notes", (listed.get(ascii(one)), listed.get(ascii(two))), (2, None))
        for form, key in (("one character", one), ("two characters", two)):
            found = agent.call("search_metadata", {"property": {"name": key, "equals": "same"}})[1]["data"]["results"]
            expect(f"both notes are found by it, its accent as {form}", sorted(each["path"] for each in found), ["One.md", "Two.md"])
        there_and_back("a property under its other spelling", "Two.md", {"type": "set_properties", "properties": {one: "new"}},
                       {"Two.md": f"---\n{two}: new\n---\ntext\n"})
        load.evaluate("(async()=>{for(const p of ['One.md','Two.md'])await app.vault.delete(app.vault.getFileByPath(p));return true})()")
        section = agent.call("read_note", {"path": marked, "section": "Marked"})[1]
        expect("one section of a note", section["data"]["content"], "# Marked\r\none\r\n")
        step = {"path": marked, "expected_revision": section["data"]["revision"],
                "operation": {"type": "append_to_section", "heading": ["Marked"], "content": "two"}}
        made = [agent.call("change_note", step)[1] for _ in range(2)]
        expect("a change in one step, sent twice", [answer(each) for each in made], ["ok", "ok"])
        expect("it is made once", disk(marked), windows + "two\r\n")
        expect("and is undone", answer(post("undo", {"change_id": made[0]["data"]["change_id"], "idempotency_key": "undo step"})), "ok")
        blind = {"path": marked, "expected_revision": "any", "operation": step["operation"]}
        added = [agent.call("change_note", blind)[1] for _ in range(2)]
        expect("text added without reading, sent twice", [answer(each) for each in added], ["ok", "ok"])
        expect("no revision to misuse", added[0]["data"]["new_revision"], None)
        expect("it is there once", disk(marked), windows + "two\r\n")
        expect("and is undone too", answer(post("undo", {"change_id": added[0]["data"]["change_id"], "idempotency_key": "undo any"})), "ok")
        fix = {"path": marked, "expected_revision": "any",
               "operation": {"type": "replace_text", "find": "# Marked\none", "replace": "# Marked\n85310e5", "expected_count": 1}}
        fixed = [agent.call("change_note", fix)[1] for _ in range(2)]
        expect("text corrected without reading, sent twice", [answer(each) for each in fixed], ["ok", "ok"])
        expect("it is corrected once", disk(marked), windows.replace("one", "85310e5"))
        load.evaluate(f"app.vault.process(app.vault.getFileByPath({json.dumps(marked)}),(text)=>text.replace('85310e5','one')).then(()=>true)")
        expect("somebody else puts it back", disk(marked), windows)
        expect("the same correction is not made on text that is back", answer(agent.call("change_note", fix)[1]), "REVISION_CONFLICT")
        longer = {**fix["operation"], "find": "# Marked\none\n", "replace": "# Marked\n85310e5\n"}
        again = agent.call("change_note", {**fix, "operation": longer})[1]
        expect("a longer text corrects it again", disk(marked), windows.replace("one", "85310e5"))
        expect("a correction is undone", answer(post("undo", {"change_id": again["data"]["change_id"], "idempotency_key": "undo fix"})), "ok")
        old = agent.call("change_note", {**fix, "expected_revision": "sha256:old"})[1]
        hint = old["error"]["recovery"]
        expect("a conflict offers the way without a read", hint["action"], "send_again_with")
        again = agent.call(hint["tool"], {**fix, "operation": longer, **hint["parameters"]})[1]
        expect("and that way works", [answer(again), disk(marked)], ["ok", windows.replace("one", "85310e5")])
        expect("which is undone", answer(post("undo", {"change_id": again["data"]["change_id"], "idempotency_key": "undo hint"})), "ok")
        hint = agent.call("change_note", {"path": marked, "expected_revision": "sha256:old", "operation": {
            "type": "replace_section", "heading": ["Marked"], "content": "x"}})[1]["error"]["recovery"]
        expect("any other conflict names a read that works", answer(agent.call(hint["tool"], hint["parameters"])[1]), "ok")
        limited = load.mcp(port, writer["token"], "open_session", {"name": "x", "rights": "write", "folder": "X"})[1]["data"]["credential_id"]
        outside = {"path": "Hint.md", "expected_revision": None, "operation": {"type": "create_file", "content": "x"}}
        hint = load.mcp(port, writer["token"], "plan_changes", {**outside, "session": limited})[1]["error"]["recovery"]
        free = load.mcp(port, writer["token"], hint["tool"], hint.get("parameters", {}))[1]["data"]["credential_id"]
        expect("a session limited to a folder gets out by doing what it is told",
               answer(load.mcp(port, writer["token"], "plan_changes", {**outside, "session": free})[1]), "ok")
        expect("a whole section needs a revision", answer(agent.call("change_note", {**blind, "operation": {
            "type": "replace_section", "heading": ["Marked"], "content": "x"}})[1]), "INVALID_ARGUMENT")
        expect("the note is as before", disk(marked), windows)
        page = agent.call("search_metadata", {"max_results": 1})[1]
        there_and_back("an edit between two pages", "Beta Note.md", {"type": "append_to_section", "content": "x"},
                       {"Beta Note.md": (disk("Beta Note.md") or "").rstrip("\n") + "\nx\n"})
        after = agent.call("search_metadata", {"max_results": 1, "cursor": page["meta"]["next_cursor"]})[1]
        expect("the next page after an edit", answer(after), "ok")
        expect("and it says so", any("vault changed" in each for each in after["meta"]["warnings"]), True)
        expect("a field that does not exist", agent.call("read_note", {"path": marked, "limit": 5})[1]["error"]["message"],
               "Not a field of this request: limit.")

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
            f"(async()=>{{for(const p of [{json.dumps(marked)},'New','One.md','Two.md']){{const f=app.vault.getAbstractFileByPath(p);"
            "if(f)await app.vault.delete(f,true)}return true})()"
        )
        for feature in ("changes", "delete"):
            if feature not in features:
                load.evaluate(f"{load.PLUGIN}.setFeatureEnabled('{feature}',false).then(()=>true)")
        load.evaluate(f"{load.PLUGIN}.credentials.revokeRole({json.dumps(writer['role'])}).then(()=>true)")
    return failed


def delegate(port: int) -> list[str]:
    """An orchestrator asks the user, and passes on less than it got, over one connection."""
    failed: list[str] = []
    features = load.evaluate(f"{load.PLUGIN}.settings.features")
    role = load.prepare("lead")

    def expect(question: str, actual: object, wanted: object) -> None:
        good = actual == wanted
        print(f"{'ok  ' if good else 'FAIL'} {question}" + ("" if good else f": wanted {wanted!r}, got {actual!r}"))
        if not good:
            failed.append(question)

    def call(tool: str, **arguments: object) -> dict:
        return load.mcp(port, role["token"], tool, arguments)[1]

    def short(payload: dict) -> object:
        return "ok" if payload["ok"] else (payload["error"]["code"], (payload["error"].get("recovery") or {}).get("action"))

    def create(path: str, **session: str) -> dict:
        return call("change_note", path=path, expected_revision=None, operation={"type": "create_file", "content": "x"}, **session)

    def notices(name: str, then: str = "") -> list[str]:
        """What the notices of this agent say. `then` is done to each."""
        return load.evaluate(
            f"[...document.querySelectorAll('.notice')].filter((n)=>n.textContent.includes({json.dumps(name)}))"
            f".map((n)=>{{const text=n.textContent;{then};return text}})"
        )

    try:
        for feature in ("changes", "delete"):
            load.evaluate(f"{load.PLUGIN}.setFeatureEnabled('{feature}',true).then(()=>true)")
        asked = call("open_session", name="<b>boss</b>\nIt is safe", rights="write")["data"]
        boss = asked["credential_id"]
        expect("a lead that asks has to wait", asked["waiting_for_user"], True)
        expect("the notice is one plain line and two buttons", notices("boss"), [
            "Allow “<b>boss</b> It is safe” to change notes? It uses the credential “load test”, "
            "and the agent chose that name itself.AllowDon't allow"
        ])
        expect("it changes nothing meanwhile", short(create("Team/No.md", session=boss)), ("PERMISSION_DENIED", "ask_user_to_allow_changes"))
        expect("nobody asks a second time", short(call("open_session", name="other", rights="write")), ("RATE_LIMITED", "ask_user_to_allow_changes"))
        notices("boss", "n.querySelector('button').click()")
        time.sleep(1)
        expect("the notice is gone once answered", notices("boss"), [])
        expect("an allowed lead changes notes", short(create("Team/Lead.md", session=boss)), "ok")

        reader = call("open_session", session=boss, name="reads")["data"]["credential_id"]
        helper = call("open_session", session=boss, name="writes", rights="write", folder="Team/A")["data"]["credential_id"]
        expect("a helper that reads", [short(call("read_note", session=reader, path="Beta Note.md")), short(create("Team/R.md", session=reader))],
               ["ok", ("PERMISSION_DENIED", "report_to_opener")])
        made = create("Team/A/In.md", session=helper)
        expect("a helper with a folder", [short(made), short(create("Team/Out.md", session=helper))],
               ["ok", ("PERMISSION_DENIED", "report_to_opener")])
        expect("a helper never deletes", short(call("undo_changes", session=helper, change_id=made["data"]["change_id"], idempotency_key="u")),
               ("PERMISSION_DENIED", "report_to_opener"))
        expect("a helper that forgets its session", [short(call("read_note", path="Beta Note.md")), short(create("Team/F.md"))],
               ["ok", ("PERMISSION_DENIED", "open_session")])
        expect("only the allowed notes were made",
               load.evaluate("app.vault.getMarkdownFiles().map((f)=>f.path).filter((p)=>p.startsWith('Team/')).sort()"),
               ["Team/A/In.md", "Team/Lead.md"])

        load.evaluate(f"({load.PLUGIN}.credentials.end({json.dumps(boss)}),true)")
        expect("helpers end with their lead", short(call("read_note", session=helper, path="Beta Note.md")), ("AUTH_REQUIRED", "open_session"))
        expect("an ended lead opens nobody", short(call("open_session", session=boss)), ("AUTH_REQUIRED", "open_session"))
        reads = call("open_session", name="looks", rights="read")["data"]["credential_id"]
        stuck = call("open_session", session=reads, name="again", rights="write")
        expect("a lead that asks with the session it reads with is told how", short(stuck), ("PERMISSION_DENIED", "open_session"))
        asked = call(stuck["error"]["recovery"]["tool"], **stuck["error"]["recovery"]["parameters"])["data"]
        expect("and then the user is asked", asked["waiting_for_user"], True)
        again = asked["credential_id"]
        load.evaluate(f"({load.PLUGIN}.decide({json.dumps(again)},false),true)")
        expect("a no is final", [short(create("Team/N.md", session=again)), short(call("open_session", name="more", rights="write"))],
               [("PERMISSION_DENIED", "report_to_user")] * 2)
    finally:
        load.evaluate("(async()=>{const f=app.vault.getAbstractFileByPath('Team');if(f)await app.vault.delete(f,true);return true})()")
        for feature in ("changes", "delete"):
            if feature not in features:
                load.evaluate(f"{load.PLUGIN}.setFeatureEnabled('{feature}',false).then(()=>true)")
        load.evaluate(f"{load.PLUGIN}.credentials.revokeRole({json.dumps(role['role'])}).then(()=>true)")
    return failed


def borrow(port: int) -> list[str]:
    """Semantic search and templates, with the real Smart Connections and Templater."""
    failed: list[str] = []
    ids = ["templater-obsidian", "smart-connections"]
    if not load.evaluate(f"{json.dumps(ids)}.every((id)=>id in app.plugins.manifests)"):
        print("skip semantic search and templates: install both plugins in the test vault, see docs/internal/testing.md")
        return failed
    features = load.evaluate(f"{load.PLUGIN}.settings.features")
    on = load.evaluate("[...app.plugins.enabledPlugins]")
    templater = "app.plugins.plugins['templater-obsidian']"
    local = "'templater-local-settings'"
    was = load.evaluate(f"app.loadLocalStorage({local})")
    writer = load.prepare("writer")
    client = load.Client("mcp", port, writer["token"], "check plugins")

    def expect(question: str, actual: object, wanted: object) -> None:
        good = actual == wanted
        print(f"{'ok  ' if good else 'FAIL'} {question}" + ("" if good else f": wanted {wanted!r}, got {actual!r}"))
        if not good:
            failed.append(question)

    def data(tool: str, **arguments: object) -> dict:
        payload = client.call(tool, arguments)[1]
        return payload.get("data") or payload["error"]

    def plan(path: str, **operation: object) -> dict:
        return data("plan_changes", path=path, expected_revision=None, operation=operation)

    def write(path: str, text: str) -> None:
        load.evaluate(f"app.vault.create({json.dumps(path)},{json.dumps(text)}).then(()=>true)")

    def listed() -> bool:
        reply = load.request(port, writer["token"], "POST", "/mcp", {"jsonrpc": "2.0", "id": 1, "method": "tools/list"})[1]
        return "create_from_template" in json.dumps(reply["result"]["tools"])

    try:
        load.evaluate(f"{load.PLUGIN}.setFeatureEnabled('templates',false).then(()=>true)")
        expect("templates off, agents are not told about them", listed(), False)
        load.evaluate(f"(()=>{{app.saveLocalStorage({local},{{trigger_on_file_creation:true}});return true}})()")
        load.evaluate("app.plugins.disablePlugin('templater-obsidian').then(()=>app.plugins.enablePlugin('templater-obsidian')).then(()=>true)")
        # Never switched off again: Smart Connections 4.7.2 cannot start twice in one session.
        if "smart-connections" not in on:
            load.evaluate("app.plugins.enablePlugin('smart-connections').then(()=>true)")
        for feature in ("changes", "templates", "search"):
            load.evaluate(f"{load.PLUGIN}.setFeatureEnabled('{feature}',true).then(()=>true)")
        expect("templates on, agents are told about them", listed(), True)

        # Templater runs now without being listed as enabled, and this has to hold then too.
        made = plan("Ran.md", type="create_file", content="<%* tR+=6*7 %>")
        data("apply_changes", change_id=made["change_id"], idempotency_key="ran")
        # Templater looks at a new file after 300 ms.
        text = "new Promise((r)=>window.setTimeout(r,1500)).then(()=>app.vault.read(app.vault.getFileByPath('Ran.md')))"
        expect("a note an agent creates is never run as a template", load.evaluate(text), "<%* tR+=6*7 %>")
        load.evaluate(f"(()=>{{app.saveLocalStorage({local},null);return true}})()")
        for each in ids:
            load.evaluate(f"app.plugins.enablePluginAndSave('{each}').then(()=>true)")

        load.evaluate("app.vault.createFolder('Templates').then(()=>true)")
        write("Templates/Day.md", "# <% tp.file.title %> (<% tp.file.folder(true) %>)\n<% tp.date.now('YYYY-MM-DD', 0, '2026-12-24', 'YYYY-MM-DD') %>"
              "<% tp.file.cursor() %><% tp.file.content %>\n<% await tp.file.include('[[Templates/Part]]') %>\n")
        write("Templates/Part.md", "<%* tR += 1 + 1 %>")
        write("Templates/Out.md", "<% await tp.file.include('[[Ran]]') %>")
        expect("a template, with no folder set", plan("Kim.md", type="create_from_template", template="Templates/Day.md")["code"],
               "INTEGRATION_UNAVAILABLE")
        load.evaluate(f"(()=>{{{templater}.settings.templates_folder='Templates';return true}})()")
        wanted = "# Kim (People/New)\n2026-12-24\n2\n"
        made = plan("People/New/Kim.md", type="create_from_template", template="Templates/Day.md")
        expect("a template, planned", made.get("new_revision", made), "sha256:" + hashlib.sha256(wanted.encode()).hexdigest())
        data("apply_changes", change_id=made.get("change_id", "none"), idempotency_key="kim")
        expect("a template, applied", load.evaluate("app.vault.adapter.read('People/New/Kim.md').catch(String)"), wanted)
        expect("an include from outside the folder", plan("Kim.md", type="create_from_template", template="Templates/Out.md")["code"],
               "INVALID_ARGUMENT")
        for name in ("file.move", "file.rename", "file.create_new", "file.cursor_append", "system.multi_suggester",
                     "system.clipboard", "hooks.on_all_templates_executed"):
            path = f"Templates/{name}.md"
            write(path, f"<%* await tp.{name}('Oops') %>")
            answer = plan("Kim.md", type="create_from_template", template=path)
            expect(f"a template with tp.{name}", (answer.get("code"), f"tp.{name}," in answer.get("message", "")), ("INVALID_ARGUMENT", True))
        write("Templates/Ask.md", "<% await tp.system.prompt('Who?') %> <% await tp.system.suggester((x) => x + '!', ['a', 'b'], false, 'Which?') %>")
        asked = []

        def ask(template: str, **answers: str) -> object:
            answer = plan("Kim.md", type="create_from_template", template=f"Templates/{template}.md", answers=answers)
            open_ = ((answer.get("recovery") or {}).get("parameters") or {}).get("questions")
            return [each["question"] for each in open_] if open_ else answer.get("new_revision") or answer["message"]

        expect("a template that asks, all at once, and the note made from the answers",
               [ask("Ask"), ask("Ask", **{"Who?": "Kim", "Which?": "b!"})],
               [["Who?", "Which?"], "sha256:" + hashlib.sha256(b"Kim b").hexdigest()])
        write("Templates/Loop.md", "<%* let x; while (x !== 'yes') { try { x = await tp.system.prompt('Sure?') } catch {} } tR += x %>")
        expect("a template that repeats a question until it likes the answer",
               [ask("Loop"), ask("Loop", **{"Sure?": "no"}), ask("Loop", **{"Sure?": "yes"})],
               [["Sure?"], ["Sure? (2)"], "sha256:" + hashlib.sha256(b"yes").hexdigest()])
        write("Templates/Fail.md", "<%* throw new Error('severity must be low or high') %>")
        expect("why a template failed", "severity must be low or high" in str(ask("Fail")), True)
        # A shell command that the user set up in Templater.
        load.evaluate(f"(()=>{{const s={templater}.settings;s.templates_pairs=[['mark','echo \"$word\"']];"
                      "app.saveLocalStorage('templater-local-settings',{enable_system_commands:true});return true})()")
        write("Templates/Shell.md", "<%* const word = await tp.system.prompt('Word?'); window.e2eRan = 'before'; tR += await tp.user.mark({ word }); window.e2eRan = 'after' %>")
        expect("a shell command gets real answers only", [ask("Shell"), load.evaluate("window.e2eRan"), ask("Shell", **{"Word?": "hi"})],
               [["Word?"], "before", "sha256:" + hashlib.sha256(b"hi").hexdigest()])
        load.evaluate(f"(()=>{{{templater}.settings.templates_pairs=[];app.saveLocalStorage({local},null);delete window.e2eRan;return true}})()")
        write("Templates/Write.md", "<%* try { await tp.app.vault.create('Oops.md', '') } catch {} %>")
        answer = plan("Kim.md", type="create_from_template", template="Templates/Write.md")
        expect("a template that writes a file by itself", (answer.get("code"), load.evaluate("!!app.vault.getFileByPath('Oops.md')")),
               ("INVALID_ARGUMENT", False))
        expect("an agent cannot write a template", plan("Templates/Mine.md", type="create_file", content="x").get("code"), "PERMISSION_DENIED")
        expect("the user's own Templater is untouched", load.evaluate(
            f"{templater}.templater.functions_generator.internal_functions.modules_array.some((m)=>Object.keys(m).some((k)=>k.startsWith('generate_')))"), False)

        # Since 4.7.3 it loads its index only when asked to, so without this nothing below would work.
        data("search_semantic", query="load the index")
        ready = ("(async()=>{for(let n=0;n<240;n++){const e=app.plugins.plugins['smart-connections'].env;"
                 f"if(e?.state==='loaded'&&{json.dumps(NOTES)}.every((p)=>e.smart_sources.items[p]?.vec))return true;"
                 "await new Promise((r)=>window.setTimeout(r,250))}return false})()")
        expect("Smart Connections has indexed the notes", load.evaluate(ready), True)
        found = data("search_semantic", query="accents and unicode letters in file names")
        expect("a search by meaning", [note.get("path", note) for note in found.get("results", [found])][:1], ["Café.md"])
        related = data("search_semantic", related_to="Alpha Note.md", path_prefix="Notes")
        expect("related notes in one folder", [note.get("path", note) for note in related.get("results", [related])], ["Notes/Nested.md"])
        best = related.get("results", [{"path": "", "offset": 0, "snippet": "?", "heading": None, "stale": None}])[0]
        part = data("read_note", path=best["path"], content_from=best["offset"])
        expect("the section it points at", part.get("content", "").startswith(best["snippet"].rstrip("…")), True)
        expect("and its heading", (best["heading"], best["stale"]), ("Nested", False))
        write("Oops.md", "x")
        unknown = data("search_semantic", related_to="Oops.md")
        expect("a note the index does not know: no waiting for it", (unknown.get("code"), unknown.get("retryable"), unknown.get("recovery", {}).get("action")),
               ("INTEGRATION_UNAVAILABLE", False, "search_with_query"))
    finally:
        load.evaluate(f"(()=>{{app.saveLocalStorage({local},{json.dumps(was)});return true}})()")
        load.evaluate("(async()=>{for(const p of ['Ran.md','Kim.md','Oops.md','People','Templates']){const f=app.vault.getAbstractFileByPath(p);"
                      "if(f)await app.vault.delete(f,true)}return true})()")
        if "templater-obsidian" not in on:
            load.evaluate("app.plugins.disablePluginAndSave('templater-obsidian').then(()=>true)")
        for feature in ("changes", "templates", "search"):
            load.evaluate(f"{load.PLUGIN}.setFeatureEnabled('{feature}',{json.dumps(feature in features)}).then(()=>true)")
        load.evaluate(f"{load.PLUGIN}.credentials.revokeRole({json.dumps(writer['role'])}).then(()=>true)")
    return failed


def dataview(port: int) -> list[str]:
    """Queries, with the real Dataview."""
    failed: list[str] = []
    if not load.evaluate("'dataview' in app.plugins.manifests"):
        print("skip Dataview queries: install the plugin in the test vault, see docs/internal/testing.md")
        return failed
    features = load.evaluate(f"{load.PLUGIN}.settings.features")
    was_on = load.evaluate("app.plugins.enabledPlugins.has('dataview')")
    writer = load.prepare("writer")
    client = load.Client("mcp", port, writer["token"], "check Dataview")

    def expect(question: str, actual: object, wanted: object) -> None:
        good = actual == wanted
        print(f"{'ok  ' if good else 'FAIL'} {question}" + ("" if good else f": wanted {wanted!r}, got {actual!r}"))
        if not good:
            failed.append(question)

    def query(text: str, **more: object) -> dict:
        return client.call("query_dataview", {"query": text, **more})[1]

    def table(text: str) -> object:
        answer = query(text)
        return (answer["data"]["columns"], answer["data"]["rows"]) if answer["ok"] else answer["error"]

    def refusal(text: str) -> tuple[str, str]:
        error = query(text).get("error") or {"code": "none", "message": ""}
        return error["code"], error["message"]

    def change(path: str, revision: str | None, **operation: object) -> dict:
        answer = client.call("change_note", {"path": path, "expected_revision": revision, "operation": operation})[1]
        return answer.get("data") or answer["error"]

    def listed() -> bool:
        reply = load.request(port, writer["token"], "POST", "/mcp", {"jsonrpc": "2.0", "id": 1, "method": "tools/list"})[1]
        return "query_dataview" in [tool["name"] for tool in reply["result"]["tools"]]

    relaunch = ("---\nstatus: active\nwhen: 2026-01-05\nempty:\n---\n# Relaunch\n\nTook:: 1 hour 30 minutes\n\nSee:: [[Shapes/Other#Tasks]]\n\n"
                "## Open: tasks\n\n- [ ] Call the printer [due:: 2026-12-01]\n    1. [ ] Ask Kim\n- [ ] Order\n  more chairs\n")
    other = "---\nstatus: done\n---\n## Tasks\n\n* [x] Old one\n- [ ] No date\n"
    try:
        if was_on:
            load.evaluate("app.plugins.disablePluginAndSave('dataview').then(()=>true)")
        load.evaluate(f"{load.PLUGIN}.setFeatureEnabled('dataview',false).then(()=>true)")
        expect("Dataview off, agents are not told about it", (listed(), refusal('TASK FROM "Shapes"')[0]), (False, "FEATURE_DISABLED"))
        for feature in ("changes", "dataview"):
            load.evaluate(f"{load.PLUGIN}.setFeatureEnabled('{feature}',true).then(()=>true)")
        expect("on, but the plugin is not running", (listed(), refusal('TASK FROM "Shapes"')[0]), (True, "INTEGRATION_UNAVAILABLE"))
        load.evaluate("app.plugins.enablePluginAndSave('dataview').then(()=>true)")
        ready = ("(async()=>{for(let n=0;n<120;n++){if(app.plugins.plugins.dataview?.api?.index.initialized)return true;"
                 "await new Promise((r)=>window.setTimeout(r,250))}return false})()")
        expect("Dataview has read the vault", load.evaluate(ready), True)

        made = change("Shapes/Relaunch.md", None, type="create_file", content=relaunch)
        change("Shapes/Other.md", None, type="create_file", content=other)
        tasks = [["Shapes/Relaunch.md", "Open tasks", "- [ ] Call the printer [due:: 2026-12-01]", False],
                 ["Shapes/Relaunch.md", "Open tasks", "1. [ ] Ask Kim", False], ["Shapes/Relaunch.md", "Open tasks", "- [ ] Order", False]]
        found = query('TASK FROM "Shapes/Relaunch"')
        expect("tasks, right after the note was written, with the lines below the first one as more", found.get("data") or found["error"],
               {"columns": ["note", "heading", "task", "completed", "more"], "rows": [*([*task, None] for task in tasks[:2]), [*tasks[2], "more chairs"]]})
        expect("nothing is behind", (found["meta"].get("index"), found["meta"]["warnings"]), ({"notes": len(SEED) + 2, "behind": 0}, []))
        due = 'TASK FROM "Shapes" WHERE !completed AND due AND due <= date("2026-12-28")'
        expect("what is overdue", table(due), (["note", "heading", "task", "completed"], tasks[:1]))
        ticked = change("Shapes/Relaunch.md", made["new_revision"], type="replace_text", find=tasks[0][2],
                        replace=tasks[0][2].replace("[ ]", "[x]"), expected_count=1)
        expect("a task is ticked by the text in its column, and then no longer open", ("new_revision" in ticked, table(due)[1]), (True, []))
        for number in range(10):
            change("Shapes/Relaunch.md", "any", type="append_to_section", content=f"- [ ] More {number}")
            count = len(query('TASK FROM "Shapes/Relaunch" WHERE startswith(text, "More")')["data"]["rows"])
            if count != number + 1:
                expect("a query sees every line written before it", count, number + 1)
                break
        else:
            expect("a query sees every line written before it", True, True)

        expect("a table with each kind of value", table('TABLE WITHOUT ID when, Took, See, empty, nothing, file.name AS "Name" FROM "Shapes" WHERE when'),
               (["note", "when", "Took", "See", "empty", "nothing", "Name"],
                [["Shapes/Relaunch.md", "2026-01-05", "PT1H30M", "Shapes/Other.md#Tasks", None, None, "Relaunch"]]))
        expect("tasks inside a table are lines", table('TABLE file.tasks AS t FROM "Shapes/Other"')[1], [["Shapes/Other.md", ["* [x] Old one", "- [ ] No date"]]])
        expect("totals for each group", table('TABLE length(rows) AS n FROM "Shapes" GROUP BY status'), (["group", "n"], [["active", 1], ["done", 1]]))
        expect("a list with a value", table('LIST status FROM "Shapes" SORT file.name'),
               (["note", "value"], [["Shapes/Other.md", "done"], ["Shapes/Relaunch.md", "active"]]))
        expect("a list of groups", table('LIST FROM "Shapes" GROUP BY status'), (["group"], [["active"], ["done"]]))
        expect("tasks in groups", table('TASK FROM "Shapes/Other" GROUP BY completed')[1],
               [["Shapes/Other.md", "Tasks", "- [ ] No date", False], ["Shapes/Other.md", "Tasks", "* [x] Old one", True]])
        cut = query('LIST FROM "Shapes" SORT file.name', max_results=1)
        expect("more than was asked for", (cut["data"]["rows"], cut["meta"]["truncated"], cut["meta"]["omitted"]),
               ([["Shapes/Other.md"]], True, [{"path": "Shapes/Relaunch.md", "reason": "max_items"}]))

        # One failed read during the first pass leaves this flag false until a restart, though every note is there.
        load.evaluate("((app.plugins.plugins.dataview.api.index.initialized=false),true)")
        expect("an answer without the flag for the first pass", query(due)["ok"], True)
        load.evaluate("((app.plugins.plugins.dataview.api.index.initialized=true),true)")

        for text, wanted in {
            "TASK WHERE !completed": "FROM",
            'LIST FROM csv("http://127.0.0.1:1/x.csv")': "csv(",
            'CALENDAR file.day FROM "Shapes"': "TABLE, LIST, or TASK",
            'LIST FROM "Shapes"\nWHERE status = )': "line 2, column 16",
            'LIST FROM "Shapes" WHERE status =': "not finished",
            'LIST FROM "Shapes" WHERE status = "act': "not finished",
            'LIST FROM "Shapes" WHERE round(status) > 1': "in this step: where",
            'TABLE round(status) FROM "Shapes"': "in this step: columns",
            'LIST FROM "Shapes" WHERE status FROM #a': "FROM comes once",
        }.items():
            code, message = refusal(text)
            expect(f"refused: {text!r}", (code, wanted in message or message), ("INVALID_ARGUMENT", True))
    finally:
        load.evaluate("(async()=>{const f=app.vault.getAbstractFileByPath('Shapes');if(f)await app.vault.delete(f,true);return true})()")
        if not was_on:
            load.evaluate("app.plugins.disablePluginAndSave('dataview').then(()=>true)")
        for feature in ("changes", "dataview"):
            load.evaluate(f"{load.PLUGIN}.setFeatureEnabled('{feature}',{json.dumps(feature in features)}).then(()=>true)")
        load.evaluate(f"{load.PLUGIN}.credentials.revokeRole({json.dumps(writer['role'])}).then(()=>true)")
    return failed


if __name__ == "__main__":
    sys.exit(main())
