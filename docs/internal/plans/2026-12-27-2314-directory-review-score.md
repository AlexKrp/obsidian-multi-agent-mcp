# A better review score in the Obsidian directory

**Goal:** the directory shows "Excellent" for the review of this plugin. On 2026-12-27, version 0.3.1 has "Excellent" for health and
"Satisfactory" for the review.

**Not known:** which findings decide the word, and how much each counts. The directory does not say. So: fix what is real, then look at
the score with **Review branch** on the plugin's management page. It scans a branch without a release.

**Rules:** nothing in the published contract changes for the score, and no safety is given up for it.

## Tasks

| # | Finding | What it is | What to do | State |
| --- | --- | --- | --- | --- |
| S-1 | Imports that are never used, 7 | Real. Five names in four files | Remove them. If only a comment uses a name, write it there as plain code | done |
| S-2 | No attestation for `main.js` and `styles.css` | Real. Proof that the files were built from this source | `actions/attest` in `release.yml`, pinned, for all three files, with `id-token: write` and `attestations: write` on the release job only | done with 0.3.2, all three signatures verified |
| S-3 | `setTimeout` and `clearTimeout` without `window`, 5 | Real, no effect today | Use `window.` in `src/integrations/`, and see that the tests have a `window` there | done |
| S-4 | A cast to `TFile` in `obsidian-templater.ts` | On purpose: a stand-in for a note that does not exist yet, so `instanceof` has nothing to check | Look for a way without the cast. If there is none, leave it | done: the helper is typed by the object it copies |
| S-5 | Unsafe call, member, assignment, and return in `main.ts`, 6 | All from the one use of `moment` | #25 changed that line after 0.3.1. Look at a new scan first | done with #25, gone from our own lint |
| S-6 | `Server` of the MCP library is deprecated | Its replacement wants schemas in its own form. Ours come from the OpenAPI document | Check whether `McpServer` takes ready-made JSON schemas. If not, leave it | done: `McpServer`, with our own handlers on the server inside it |
| S-7 | `js-yaml` should be replaced | See below | Use Obsidian's own functions (the user, 2026-12-27) | done, #30 |
| S-8 | `global`, 3 | False alarm: the name of a field, not the global object. In `limits.ts` it is part of the published limits | Leave it there. Rename it in `ratelimit.ts` only if a scan shows that it counts | the three types now name the field as text. The API and the built plugin are the same. To be confirmed by a scan |
| S-9 | Scan again, then release | | **Review branch** on the branch with the fixes, compare with the list below, release, and note the new score here | 0.3.2 scanned on 2026-12-28, see below. The next scan is for S-8 |

Our own `task lint` shows most of these findings, because it uses the same Obsidian rules. For `src/`, four of the rules are now errors,
so they cannot come back.

## js-yaml, S-7

Obsidian's `parseYaml` and `stringifyYaml` replace it. Measured first with 83 difficult properties in Obsidian 1.13.4 and 1.16.2: both use
the `yaml` package inside, so the tests use that one as a stand-in. Two things stay as they were, because Obsidian's reading would lose
them: text such as `85310e5` is not a number, and a `!!set` or `!!omap` is plain data. This also makes js-yaml 5 (#27) unnecessary.

## What stays

These describe what the plugin does. They cannot be fixed away, only explained. The README does that under "Network and files outside the
vault".

| Finding | Why |
| --- | --- |
| Network calls, `localhost` | The plugin answers on `127.0.0.1` and contacts no remote service. The calls counted are probably code inside the libraries. Not checked one by one |
| Base64, `atob` and `btoa` | Our page cursors, and code inside the libraries. Nothing is hidden with it |
| Direct file system access | The change history and the request log are kept outside the vault on purpose, so they are not synced |
| Vault enumeration | Search and folder lists need the list of notes |
| Clipboard | Only the copy buttons in the settings. They write and never read |

Malware, obfuscation, and network scans say "not available". That is on the directory's side.

## The review of 0.3.2

Four findings are left, as the user pasted them on 2026-12-28:

| Level | Finding | |
| --- | --- | --- |
| Warning | `global`, 3 | S-8. Our own lint has a newer version of this rule, which does not report the name of a field |
| Warning | Direct file system access | Stays, see above |
| Recommendation | Vault enumeration | Stays, see above |
| Recommendation | Clipboard access | Stays, see above |

## The review of 0.3.1, as shown

```text
Plugin might make requests to external domains
External network calls should be disclosed in the plugin README and only made with user knowledge.
localhost
Number of network request calls
All network requests should be necessary and disclosed to users.
16 network calls
Code uses runtime base64 encode or decode calls
Runtime base64 decoding is sometimes used to hide API keys, URLs, or code payloads from static analysis.
atob/btoa
Malware scan not available.
Obfuscation scan not available.
Network requests scan not available.
Warnings
17
Avoid using 'global'. Use 'window' or 'activeWindow' for popout window compatibility.
3
src/core/limits.ts:58
src/core/limits.ts:92
src/core/ratelimit.ts:397
Use 'window.setTimeout()' instead of 'setTimeout()' for popout window compatibility.
3
src/integrations/obsidian-smart-connections.ts:93
src/integrations/obsidian-templater.ts:157
src/integrations/obsidian-templater.ts:321
Use 'window.clearTimeout()' instead of 'clearTimeout()' for popout window compatibility.
2
src/integrations/obsidian-smart-connections.ts:100
src/integrations/obsidian-templater.ts:338
Unsafe call of an error or any typed value
2
@typescript-eslint/no-unsafe-call
src/main.ts:553
src/main.ts:553
Unsafe member access on an error or any typed value
2
@typescript-eslint/no-unsafe-member-access
src/main.ts:553
src/main.ts:553
Direct Filesystem Access: Uses the Node.js fs module to access the filesystem outside of the Obsidian vault API. Can read and write any file on the system.
"js-yaml" should be replaced with an alternative package.
package.json:60
Learn more
Avoid casting to 'TFile'. Use an 'instanceof TFile' check to safely narrow the type.
src/integrations/obsidian-templater.ts:182
Unsafe assignment of an error or any typed value
@typescript-eslint/no-unsafe-assignment
src/main.ts:552
Returns unsafe values from typed code
@typescript-eslint/no-unsafe-return
src/main.ts:553
Other
12
'MAX_BYTES_PER_RESPONSE' is defined but never used.
3
src/adapters/http/routes/note-read.ts:79
src/core/context/service.ts:189
src/core/search/scan.ts:70
Missing GitHub artifact attestations for release assets
2
Artifact attestations let users cryptographically verify the provenance of the release assets, proving they were built from the source repository.
main.js
styles.css
Learn more
Vault Enumeration: Enumerates all files in the vault (vault.getFiles, getMarkdownFiles, etc.). Gives the plugin access to every file path in the vault.
Clipboard Access: Reads or writes the system clipboard. May expose content copied from outside Obsidian.
'ContextInclude' is defined but never used.
src/adapters/http/routes/context.ts:69
Server is deprecated. Use {@linkcode server /mcp.McpServer | McpServer} instead for the high-level API. Only use Server for advanced use cases.
src/adapters/mcp/endpoint.ts:131
'ACCEPTED_CONTEXT_INCLUDES' is defined but never used.
src/core/context/service.ts:182
'CONTEXT_INCLUDE_VALUES' is defined but never used.
src/core/context/service.ts:183
'ApiError' is defined but never used.
src/core/search/scan.ts:60
```
