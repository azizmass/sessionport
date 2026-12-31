# sessionport

**Port AI coding sessions between tools** — Claude Code ↔ OpenCode ↔ Codex.

Move a whole conversation, or just the plan you worked out, from one tool to
another — keeping the messages, tool calls, reasoning, timestamps and working
directory intact instead of flattening it all into a pasted transcript.

<!-- absolute so it renders on npmjs.com too, where docs/ is not published -->
![sessionport in action](https://raw.githubusercontent.com/azizmass/sessionport/main/docs/demo.gif)

## Install

```bash
npm install -g sessionport
```

Or run it without installing anything:

```bash
npx sessionport
```

## Using it

**Run it with no arguments.** That is the main way to use sessionport — it walks
you through the whole thing with arrow keys, and you never have to look up a
session ID.

```bash
sessionport
```

**1. Where are you coming from?**

```
? Select source tool: (Use arrow keys)
❯ Claude Code
  OpenCode
  Codex
  Cursor
```

**2. A whole session, or just a plan?**

This question only appears when the source actually has sessions that recorded a
plan, so it stays out of the way the rest of the time.

```
? What do you want to port?
❯ A whole session
  Just a plan  (3 of 27 sessions have one)
```

Picking the plan narrows the next list down to just those sessions.

**3. Pick the session.**

Sessions are listed newest first, by name, with the ones carrying a plan marked.
Sessions that never got a name fall back to their last message, and then to the
time they were last touched — so every row says something useful.

```
? Select session (27 available, use arrows to browse):
❯ Listed display without title                                 2026-09-01 14:12 [claude-opus-5]
  PR #347 analysis                                             2026-09-01 13:14 [claude-opus-5]
  stai_backend #353 review                                     2026-08-31 20:35 [claude-opus-5]
  First chapter review                                         2026-08-30 14:35 [claude-opus-5]
  Untitled · 2026-08-27 10:35                                  2026-08-27 10:35
  SpecTraceAi/stai_frontend#466 development plan               2026-08-26 13:14 [claude-opus-5]  📋 plan
(Use arrow keys to reveal more choices)
```

**4. How much of it do you want?**

```
? Export mode: (Use arrow keys)
❯ As-is (full conversation history)
  Compacted (summarized tool calls/outputs, trimmed reasoning)
```

**5. Where is it going?**

Import writes straight into the other tool, ready to open. Export writes a file.

```
? Target:
❯ 📥 Import into Claude Code
  📥 Import into OpenCode
  📥 Import into Codex
  ───── Export to file ─────
  📄 Portable JSON (.session.json)
  📄 Readable markdown (.md)
  🌱 Seed prompt for OpenCode
  🌱 Seed prompt for Claude Code
  🌱 Seed prompt for Codex
  🌱 Seed prompt (generic)
```

That is the whole flow. `sp` is a shorter alias for the same command.

## CLI commands

Every step above has a non-interactive equivalent, for scripts, aliases and CI.

### `sessionport list <source>`

List all sessions from a tool.

```bash
sessionport list claude
sessionport list opencode
sessionport list codex
```

### `sessionport export <source> <id>`

Export a session to file.

| Option | Default | Description |
|---|---|---|
| `-t, --to` | `markdown` | Output format: `json`, `markdown`, `opencode`, `claude`, `codex`, `generic` |
| `-m, --mode` | `as-is` | `as-is` (full) or `compacted` (summarized) |
| `-o, --out` | `./export` | Output directory |
| `-q, --quiet` | — | Suppress progress output |

```bash
sessionport export claude <id> --to markdown
sessionport export opencode <id> --to json --mode compacted
sessionport export codex <id> --to codex --out ./backup
```

### `sessionport export-all <source>`

Export every session from a tool at once.

```bash
sessionport export-all claude --to markdown
sessionport export-all opencode --to json --out ./opencode-sessions
```

### `sessionport import <source> <id> <target>`

Import a session directly into another tool's database.

```bash
sessionport import claude <id> opencode
sessionport import opencode <id> claude
sessionport import codex <id> opencode --mode compacted
```

Supports Claude JSONL, OpenCode SQLite (v2's `session_v2` + `session_message`,
and the legacy `session`, `message`, `part`, `event`, `event_sequence` tables),
and Codex rollout JSONL.

### `sessionport plan <source> <id>`

Port just the plan from a session that used plan mode, instead of the whole
conversation. Claude Code records a plan as the input to the tool call that
leaves plan mode; this extracts it and hands it to the target tool as the
opening user message, so the session is ready to be executed.

```bash
sessionport plan claude <id>                    # straight into OpenCode
sessionport plan claude <id> --to markdown      # write it to ./export
sessionport plan claude <id> --to stdout        # read it in the terminal
sessionport plan claude <id> --all              # keep every revision
```

The imported OpenCode session is titled after the plan's own heading, opens on
the `plan` agent, and keeps the original working directory. A session can hold
several plans — one per revision — and the final one is used unless `--all` is
given. Sessions that never used plan mode exit with an error rather than
exporting an empty document.

Running `sessionport` with no arguments offers the same thing as step 2 of the
walkthrough above, and finds the plan-bearing sessions for you.

### `sessionport inspect <source> <id>`

Preview a session as formatted markdown in the terminal.

```bash
sessionport inspect claude <id>
sessionport inspect opencode <id> --mode as-is
```

### `sessionport convert <file>`

Convert a raw session file without scanning source directories.

```bash
sessionport convert session.jsonl --from claude --to markdown
sessionport convert rollout.jsonl --from codex --to json
```

### `sessionport cleanup opencode`

Remove orphaned sessions from OpenCode (sessions with no event history).

```bash
sessionport cleanup opencode          # delete all orphans
sessionport cleanup opencode --dry-run  # list without deleting
```

### `sessionport diff <session-a> <session-b>`

Compare two sessions, from the same tool or different ones: which messages, tool
calls and files were added, removed or changed, how tokens and estimated cost differ, and
a line-by-line diff. Messages are matched by content, so a session and its
imported copy line up.

| Option | Default | Description |
|---|---|---|
| `-s, --source` | every tool | Tool to look bare ids up in (or write `claude:<id>`) |
| `-f, --format` | `terminal` | `terminal` or `html` (one self-contained side-by-side page) |
| `-o, --out` | — | File to write; `html` defaults to `./export/diff_<a>_<b>.html` |
| `--summary` | — | Only the totals, tool calls, files and tokens |
| `--compacted` | — | Compare one session with its own compacted form |

```bash
sessionport diff claude:<id> opencode:<id>
sessionport diff <id> <id> --format html --out diff.html
sessionport diff claude:<id> --compacted --summary   # what would compaction drop?
```

Very long output is shortened: 200 lines per entry, 400 characters per line and
50,000 lines overall. The totals always cover everything. A file counts as
missing from a compacted session when compaction cut its path off.

### `sessionport plugin` and `sessionport analyze`

Plugins add sources, import targets, export formats and analyzers.

```bash
sessionport plugin install <npm-package>   # a published plugin
sessionport plugin list                    # what each one provides, and load errors
sessionport plugin remove <name>
sessionport analyze <name> [source]        # run an analyzer a plugin added
```

You can also drop a `.js` or `.mjs` file into `~/.config/sessionport/plugins/`.
Use `.mjs` on Node older than 20.19.

> **A plugin is code that runs with your full user rights every time sessionport
> starts.** It can read and change anything you can. Install only what you trust.
> npm install scripts are turned off, but that does not make a plugin safe, and
> plugins that need a compiled native module will not work.

A plugin is an ES module whose default export is
`{ name, readers?, importers?, renderers?, analyzers? }`. Its sources and targets
then work like the built-in ones, in the commands and in the wizard. Built-in names
cannot be replaced, and a plugin that fails to load is reported and skipped.
[docs/plugins/example.mjs](https://github.com/azizmass/sessionport/blob/main/docs/plugins/example.mjs)
is a complete one to start from; the types (`Plugin`, `Reader`, `Importer`,
`Renderer`, `Analyzer`) are exported from `sessionport`.

### `sessionport graph`

Build a knowledge graph across every session: which files were read or modified,
which tools, models, agents and packages were used, which errors came up and what
each session was about. It is built locally, without a model or a network request,
and saved to `~/.config/sessionport/graph.db` (SQLite).

```bash
sessionport graph                             # build, save and print a summary
sessionport graph --source claude             # only sessions from one tool
sessionport graph --open                      # explore it in the browser
sessionport graph --format graphml --out sessions.graphml   # or json, html
sessionport graph --query file:src/auth.ts    # which sessions touched this file?
sessionport graph --query topic:auth          # also tool:, directory:, package:, error:, agent:, model:
sessionport graph --clusters                  # which topics occur together?
```

`--query` and `--clusters` answer from the saved graph; run `sessionport graph`
to refresh it. `--source` rebuilds it from that tool alone. The HTML view is one
offline file that draws the most connected nodes and searches all of them.
Exports contain session titles and file paths, so read them before sharing.

### `sessionport analytics`

Token usage, estimated cost and activity across every session: totals, tokens per
day, breakdowns by tool, model and session, top tools, most-modified files and the
words your prompts use most. Everything is computed locally.

```bash
sessionport analytics                                  # all sessions, in the terminal
sessionport analytics --period 7d --source claude      # one tool, last 7 days (h, d or w)
sessionport analytics --format csv --out usage.csv     # or --format json
```

Cost is an estimate at API list prices, not what a subscription charges. Tokens of
a model without a price are left out, marked `+` (or `unknown`), and the model is
listed. Add or replace prices, in USD per million tokens, in
`~/.config/sessionport/pricing.json` or a file passed with `--pricing`:

```json
{ "my-model": { "input": 1, "output": 5, "cacheRead": 0.1, "cacheWrite": 1.25 } }
```

A session imported from another tool counts in both tools.

### `sessionport tag`, `tags` and `search`

```bash
sessionport tag <id> billing api              # add tags
sessionport tag <id> api --remove             # remove a tag
sessionport tag <id>                          # show the tags of a session
sessionport tag --auto                        # tag every session from its content
sessionport tag --auto claude                 # only one tool
sessionport tag --auto <id>                   # only one session
sessionport tags                              # each tag with its number of sessions
sessionport list claude --tag billing         # filter by tag

sessionport search "sessions where I debugged database connection issues"
sessionport search '"rate limit" retry' --source codex --tag typescript --limit 5
```

`inspect` shows the tags of the session. If an id exists in more than one tool,
add `--source <tool>`. Tags of a session you deleted later still count in `tags`.

**Automatic tags** come from fixed rules, on your machine: languages from the
files a session changed (or read several of), frameworks from the commands it
ran, the imports it wrote and the packages it added, and the kind of task (debugging, refactoring,
feature, testing, docs, review) from your own messages. The rules prefer missing
a tag over giving a wrong one. A session is read again only after it changed.
Running this again never deletes a tag you added or brings back one you removed.

**Search** covers message text, tool calls and file names, but not tool output.
It is a word search, not an embedding search: it ranks with BM25, matches word
stems (`debugged` finds `debugging`) and knows a small list of developer
synonyms, so "database connection issues" finds "fixed the postgres
ECONNREFUSED". It does not understand a paraphrase that shares no such word.
The first search builds an index and can take a while. Later ones only read
sessions that changed.

**`--llm`** is optional, for `tag --auto` and `search`. It needs
`ANTHROPIC_API_KEY`, uses `claude-haiku-5-5` unless you give `--model` or set
`SESSIONPORT_MODEL`, and sends text to the Anthropic API:

| Command | What is sent |
|---|---|
| `tag --auto --llm` | per session: the title, the start of your messages (up to 4000 characters) and the names of changed files |
| `search --llm` | your query, then the titles and snippets of up to 20 matching sessions |

Secrets in that text are not filtered out. Without `--llm`, nothing leaves your machine.

Tags are in `~/.config/sessionport/tags.db`. The search index, `search.db` in the
same folder, holds a copy of your session text, readable only by your user. You
can delete it at any time; the next search builds it again.

### `sessionport sync push|pull|status`

Back up sessions, or move them between machines. Sessions are stored as the raw
files (or database rows) of their own tool, so nothing is lost on the way back.

```bash
export SESSIONPORT_ENDPOINT=s3://my-bucket/sessions
export SESSIONPORT_PASSPHRASE='a long passphrase'

sessionport sync push --encrypt    # upload new and changed sessions
sessionport sync status            # what differs, changes nothing
sessionport sync pull              # download and restore new and changed sessions
```

| Option | Description |
|---|---|
| `-e, --endpoint <url>` | Where to store sessions (default: `SESSIONPORT_ENDPOINT`) |
| `-s, --source <tool>` | Only `claude`, `opencode` or `codex` |
| `--encrypt` | Require encryption; needs `SESSIONPORT_PASSPHRASE` |
| `--s3-endpoint <url>` | S3-compatible server: MinIO, Cloudflare R2, … |
| `--force` | Settle conflicts (`push`: keep the local version, `pull`: take the remote one) |

| Endpoint | Credentials, from the environment only |
|---|---|
| `s3://bucket/prefix` | `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_REGION`, optional `AWS_SESSION_TOKEN` |
| `gs://bucket/prefix` | `GCS_ACCESS_KEY_ID`, `GCS_SECRET_ACCESS_KEY` ([HMAC keys](https://cloud.google.com/storage/docs/authentication/hmackeys)) |
| `https://host/path` | `SESSIONPORT_TOKEN`, sent as a bearer token |
| `file:///mnt/nas/sessions` | — (the folder must exist) |

Your own `https://` server needs three requests: `GET <endpoint>/<key>` (404 when
missing), `PUT <endpoint>/<key>`, and `GET <endpoint>/?prefix=manifests/` returning
a JSON array of keys. Plain `http://` is refused unless it is localhost or the
sessions are encrypted (the bearer token itself is then still readable).

- **Conflicts.** `pull` never overwrites a session that changed here since the last
  sync: it skips it, lists it and exits with 1. `pull --force` first copies the
  local version to `~/.config/sessionport/sync/backups/`. When the same session was
  continued on two machines, `push` stores both versions.
- **Deleting.** Nothing is ever deleted from the endpoint: a session deleted here
  comes back with the next `pull`, and old versions keep using space.
- **Encryption** is AES-256-GCM with a key from your passphrase (scrypt), and is on
  whenever `SESSIONPORT_PASSPHRASE` is set. The server still sees how many sessions
  there are, their sizes and when they change. A lost passphrase cannot be recovered.
  An endpoint is either encrypted or not; use a new prefix to switch.
- **Another home directory.** Claude project folders and OpenCode directories under
  your home are renamed to match the home of the machine you pull on. Paths inside
  the conversation stay as they were. Projects outside your home need the same path.
- **Old Claude sessions.** Claude Code deletes transcripts older than
  `cleanupPeriodDays` (30 by default) when it starts, restored ones included. Raise
  it in `~/.claude/settings.json` before pulling an old backup.
- **Not synced:** Cursor and plugin sources, settings and memories, OpenCode tool approvals, shares and queued
  prompts. OpenCode must have been started once before `pull` can restore into it.

### `sessionport run` and `sessionport validate`

Describe exports, imports and sync once in a `sessionport.yaml`, keep it in
version control, and run it by hand, from cron or in CI. Nothing asks a question.

```yaml
# sessionport.yaml
sources:
  - tool: claude
    export:
      - to: markdown          # any export target, plugins included
        dir: ./docs           # relative to this file
      - to: json
        dir: ./data
        since: 30d            # optional: only sessions updated since then, or a date: 2026-01-31
  - tool: opencode
    import:                   # into opencode, from claude
      - from: claude
        mode: compacted       # optional, on exports too: as-is (default) or compacted

sync:
  push:
    endpoint: s3://my-bucket/sessions
    encrypt: true             # optional: refuse to upload unencrypted
  schedule: daily             # hourly, daily or weekly, used by --watch
```

```bash
sessionport validate                 # every problem with its line, exit code 1 if there is one
sessionport run --dry-run            # how many sessions each step would write
sessionport run                      # ./sessionport.yaml, or --config <file>
sessionport run --watch              # stay open: run again when the file changes, and on `schedule`
```

Steps run in the order of the file, the sync last. A step that fails does not stop
the others, but the exit code is then 1. Keys and passphrases stay out of the file:
they come from the same environment variables as `sessionport sync`. Read a config
you got from someone else before running it, since it says where your sessions go.

**Running it again is safe.** What was done is remembered in
`~/.config/sessionport/run.db`:

- An export is rewritten only when its session changed or the file is gone.
- A session is imported once per target tool and mode. If it goes on afterwards, the
  copy is left as it is (you may have continued it) and the run names the session with
  the command that imports it again. sessionport never deletes or replaces a copy.
- Sessions that sessionport imported are not imported any further, so `claude → opencode`
  and `opencode → claude` can stand in the same file.
- This covers `sessionport import`, `plan` and the interactive mode as well, but not imports
  made with older versions or on another machine. Use `--dry-run` before the first run.
- Ctrl+C stops after the current session. A process that is killed outright can, rarely, leave one
  copy that was not recorded, and the next run then imports that session once more.

**`schedule` installs nothing.** It applies while `run --watch` is open, which runs
the whole file at once and then every hour, day or week. A plain `run` ignores it
and does everything now, so for a schedule without an open terminal use cron:

```cron
0 9 * * * sessionport run --config "$HOME/work/sessionport.yaml"
```

An invalid edit while watching is reported, and the previous config stays in use.

### `sessionport hub`

Browse, search and manage the sessions of all tools in the browser: filters by
tool, date, model, agent and tag, a tag cloud, full-text search, a preview, and
exports of one or many sessions.

```bash
sessionport hub --open                 # read-only, on http://127.0.0.1:4664
sessionport hub --open --allow-write   # also import, delete and tag
```

| Option | Default | Description |
|---|---|---|
| `-p, --port` | `4664` | Port, `0` for any free one |
| `--host` | `127.0.0.1` | Address to listen on |
| `--allow-write` | — | Allow importing, deleting and tagging |
| `--open` | — | Open it in the browser |
| `--restore <name>` | — | Put back a deleted session and exit |

Open the link it prints: it carries an access token that is new on every start.
The first start reads every session to build the search index, which can take a
minute; the list is usable meanwhile.

Deleted sessions move to `~/.config/sessionport/trash`, one folder each. Undo in
the page, or `sessionport hub --restore <folder name>`, puts them back. Close a
session in its tool before you delete it, or the tool may write it again. A
session you pushed with `sessionport sync` stays in the backup, and the next pull
brings it back.

To use the hub from another machine, prefer an SSH tunnel
(`ssh -L 4664:127.0.0.1:4664 you@machine`). With `--host 0.0.0.0` it is served
over plain HTTP, and anyone who gets the link can read your sessions.

## Modes

| Mode | Description |
|---|---|
| `as-is` | Full fidelity — all messages, tool calls, outputs, reasoning |
| `compacted` | Tool calls → one-liners, tool outputs → `[N lines, ok]`, reasoning truncated, system/meta noise removed |

## Export Targets

| Target | Output | Use case |
|---|---|---|
| `json` | `.session.json` — full IR, machine-readable | Programmatic processing |
| `markdown` | `.md` — readable transcript | Sharing, review, documentation |
| `opencode` | `.seed.md` — context handoff prompt | Paste as first message in OpenCode |
| `claude` | `.seed.md` — context handoff prompt | Paste as first message in Claude Code |
| `codex` | `.seed.md` — context handoff prompt | Paste as first message in Codex CLI |
| `generic` | `.seed.md` — model-agnostic handoff prompt | Paste into any AI chat |

## Import Targets

| Source → Target | Format |
|---|---|
| Claude Code → OpenCode | Writes directly to `~/.local/share/opencode/opencode.db` (`session_v2` + `session_message` on OpenCode 2.x; the event-sourced tables on older versions) |
| OpenCode → Claude Code | Writes JSONL to `~/.claude/projects/<slug>/<uuid>.jsonl` |
| Claude Code → Codex | Writes rollout JSONL + index to `~/.codex/sessions/` |
| Codex → OpenCode | Writes directly to OpenCode SQLite |
| OpenCode → Codex | Writes rollout JSONL + index |
| Codex → Claude Code | Writes JSONL to Claude projects directory |

A session imported into Codex opens with `codex resume <id>` and is listed by
`codex resume` in its own directory (checked with codex-cli 0.180.0). It is filed
under the default `model_provider` in `~/.codex/config.toml`, not the source
session's, because Codex refuses a provider it does not know. Reasoning is kept for
display only and is not sent to the model. Sessions imported into Codex by
sessionport 0.3.6 or earlier cannot be opened there; import them again.

## Supported Sources

- **Claude Code** — reads `~/.claude/projects/*/*.jsonl`
- **OpenCode** — reads `~/.local/share/opencode/opencode.db` (SQLite, v2 and legacy sessions)
- **Codex** — reads `~/.codex/session_index.jsonl` + rollout JSONLs
- **Cursor** — reads `~/.config/Cursor/User/globalStorage/state.vscdb` (`~/Library/Application Support/Cursor/…` on macOS); a source only, not an import target

## Programmatic Usage

```typescript
import { ClaudeReader, OpenCodeReader, CodexReader } from 'sessionport/readers/*';
import { ClaudeImporter, OpenCodeImporter, CodexImporter } from 'sessionport/importers/*';
import { compactSession } from 'sessionport/render/*';
import { renderJson, renderMarkdown, renderSeed } from 'sessionport/render/*';

// Read
const reader = new ClaudeReader();
const sessions = reader.listSessions();
const session = reader.readSession(sessions[0].id);

// Compact
const compacted = compactSession(session);

// Export
const json = renderJson(compacted);
const md = renderMarkdown(session, { compacted: false });
const seed = renderSeed(session, 'opencode');

// Import into OpenCode
const importer = new OpenCodeImporter();
const result = importer.importSession(session);
// { target: 'opencode', sessionId: 'ses_...', path: '...', messageCount: 42 }
```

## ID Generators

```typescript
import {
  opencodeSessionId, opencodeMessageId, opencodePartId, opencodeEventId, opencodeSlug,
  claudeUuid, claudeProjectSlug,
  codexSessionId, codexTurnId, codexCallId, codexToolCallId,
} from 'sessionport/importers/*';
```

## Architecture

```
source (native format)
  └─ reader ──> SessionIR (canonical model)
                   ├─ compactor ──> SessionIR (compacted)
                   └─ renderers ──> json / markdown / seed prompts
```

The **Intermediate Representation (SessionIR)** normalizes all tool formats into:

```
Session → Message[] (role: user/assistant/system)
         → Part[] (text / reasoning / tool_call / tool_result / file / agent)
```

### Database Safety

- OpenCode imports create a backup at `opencode.db.sessionport-backup` before writing.
- Full transactional insert — if any event fails, nothing is committed.
- Cleans up orphaned sessions that have no event history via `sessionport cleanup opencode`.

## Releasing

Every push to `main` and every pull request runs `.github/workflows/ci.yml`
(build + tests on Node 20 and 22, plus a `npm pack --dry-run` check of the
published file list).

Releases are cut by tagging — `.github/workflows/publish-npm-package.yml` does the rest:

```bash
npm version patch      # or minor / major — commits and tags vX.Y.Z
git push --follow-tags
```

The publish workflow re-runs the build and tests, refuses to continue if the
tag and `package.json` version disagree or if that version is already on npm,
publishes with provenance, and opens a GitHub release with generated notes.
`workflow_dispatch` runs the same pipeline manually, which is the way to retry
a publish that failed after the tag was already pushed.

**One-time auth setup.** Publishing uses npm trusted publishing, so there is no
token to store or rotate. On npmjs.com, open the package's
*Settings → Trusted publishers* and add a GitHub Actions publisher with:

| Field | Value |
| --- | --- |
| Organization or user | `azizmass` |
| Repository | `sessionport` |
| Workflow filename | `publish-npm-package.yml` |
| Environment | *(leave empty)* |

The workflow's `id-token: write` permission does the rest. To use an automation
token instead, add it as the `NPM_TOKEN` secret and restore the `NODE_AUTH_TOKEN`
env block noted in `publish-npm-package.yml`.

Publishing by hand still works (`npm run build && npm test && npm publish`) and
requires `npm login`.

## License

MIT
