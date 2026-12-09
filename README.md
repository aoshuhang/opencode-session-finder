# session-finder

[![ci](https://github.com/aoshuhang/opencode-session-finder/actions/workflows/ci.yml/badge.svg)](https://github.com/aoshuhang/opencode-session-finder/actions/workflows/ci.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![bun](https://img.shields.io/badge/bun-%E2%89%A51.4-black)](https://bun.sh)
[![opencode](https://img.shields.io/badge/opencode-v2-6e56cf)](https://opencode.ai)

[English](README.md) | [中文](README.zh-CN.md)

**Find the conversation you half-remember — by what was said in it, not by its title.**

`/sessions` browses by title. session-finder searches the *content* of your
opencode v2 history: your prompts, the assistant's replies, compaction
summaries, session titles, and bounded tool-call digests. Press `/find`, type
three words you remember, hit Enter.

Everything runs locally. The index is a derived SQLite FTS5 sidecar; the live
`opencode.db` is opened read-only.

```
┌ Find session by content ───────────────────────────────────────────────────┐
│ wallet refund                                                      2/100   │
│                                                                            │
│ ┃ 钱包退款流程排查                                              now         │
│ ┃   退款失败是因为风控拦截，不是渠道…                                      │
│   修复 EADDRINUSE 启动冲突                                      3h         │
│   …                                                                        │
│                                                                            │
│ [ all projects ]                                   [ new tab ] [ copy resume ] │
└────────────────────────────────────────────────────────────────────────────┘
```
<sub>Illustrative layout. Results show title, age, and a one-line match.</sub>

## Contents

- [Why](#why)
- [Features](#features)
- [Requirements](#requirements)
- [Install](#install)
- [Usage](#usage)
  - [Open the dialog](#open-the-dialog)
  - [Dialog keys](#dialog-keys)
  - [Query syntax](#query-syntax)
  - [Reading results](#reading-results)
  - [Agent tool](#agent-tool)
- [How it works](#how-it-works)
- [Project layout](#project-layout)
- [Configuration](#configuration)
- [Maintenance](#maintenance)
- [Troubleshooting](#troubleshooting)
- [Privacy](#privacy)
- [Development](#development)
- [License](#license)

## Why

Session titles are written in a hurry. Six months later you remember the error
string, the command, or the decision — not the title. A plain `grep` over
`opencode.db` gives you raw JSON, no ranking, and no subagent folding; a title
picker gives you nothing if the title was "fix stuff".

session-finder keeps a small, disposable index of what was actually said, so
search stays under ~10 ms on a 9k-document history and never blocks the TUI.

## Features

- **`/find [keywords]`** — search the current project. **`/find-all`** — every
  project. Both open instantly; typing `/fin` + Enter is enough.
- **Ctrl+P** → *Find session by content* if you prefer the palette.
- **Content, not just titles** — prompts, replies, compaction summaries. A
  title-only match still surfaces (labelled), so renamed sessions are findable.
- **CJK aware** — trigram FTS for 3+ character terms, a unigram side index for
  1–2 character terms and exact quoted phrases (`退款`, `"钱包退款"`).
- **Subagent folding** — child-session hits roll up into their root, so
  sub-task chatter never floods the list.
- **Tool-call digests** — tool name, input arguments, and the leading
  output/error are searchable: "which session ran that command / hit that
  error" is answerable. File bodies are stripped (see [Privacy](#privacy)).
- **Agent tool** — `search_sessions` lets the model search history on its own
  ("how did we fix this last time?").
- **Incremental and cheap** — 12 ms wall-clock budget per search, background
  builder for cold indexes, sidecar never touches `opencode.db`.

## Requirements

| | |
|---|---|
| opencode | **v2** (developed and tested against 2.4.x–2.5.x) |
| Bun | **1.4+** on the machine running opencode (`bun:sqlite`) |
| OS | macOS, Linux, Windows |

The plugin reads opencode's v2 SQLite storage (`session_v2`,
`session_message`, `session_part`). v1-era sessions are ignored by design.

## Install

opencode v2 auto-discovers plugins in `~/.config/opencode/plugins/`. Clone the
repository there:

```sh
mkdir -p ~/.config/opencode/plugins
git clone https://github.com/aoshuhang/opencode-session-finder \
  ~/.config/opencode/plugins/session-finder
```

Restart the opencode TUI. The index builds lazily on first open. On a large
history, pre-build it once:

```sh
cd ~/.config/opencode/plugins/session-finder
bun install            # dev types only; the plugin itself has no runtime deps
bun build.mts build    # cold-build the sidecar, then prune
bun build.mts doctor   # schema, permissions, FTS integrity
```

The TUI spawns the builder automatically when the backlog is large, so the
manual step is optional.

Verify:

```sh
bun build.mts status
# indexed 8927 docs
```

Then open opencode and press `/find` (or Ctrl+P → *Find session by content*).

## Usage

### Open the dialog

| Entry point | Scope |
|---|---|
| `/find` / `/find <words>` | current project directory |
| `/find-all` / `/find-all <words>` | every project |
| Ctrl+P → *Find session by content* | palette, then Ctrl+A to switch scope |

Typing `/fin` and pressing Enter opens the dialog immediately — no need to
complete the command name.

### Dialog keys

| Key | Action |
|---|---|
| ↑ ↓ / Ctrl+P / Ctrl+N | move |
| PgUp / PgDn | page |
| Home / End | first / last |
| Ctrl+A | toggle current directory ↔ all projects (keeps the query) |
| Enter / click | open the session (same directory navigates; cross-directory opens a tab, or copies a resume command) |
| Ctrl+O | open in a background tab |
| Ctrl+Y | copy `cd '<dir>' && opencode --session '<id>'` |
| Esc | close |

Navigation and submit reuse opencode's `dialog.select.*` keybindings, so your
custom bindings keep working.

### Query syntax

| Syntax | Meaning |
|---|---|
| `wallet refund` | both terms must appear (AND) |
| `"wallet refund"` | exact adjacent phrase |
| `-archived` | exclude documents/titles containing the substring (ASCII case-insensitive) |
| `refund \| wallet` | OR: either group may match; each group is still AND |
| `after:2026-11` | sessions updated in/after local November 2026 |
| `before:2026-12-01` | sessions updated up to the end of that day |
| `@7d` / `@12h` / `@30m` | sessions updated in the last 7 days / 12 hours / 30 minutes |

Dates accept `YYYY`, `YYYY-MM`, `YYYY-MM-DD` (local time) and full ISO
timestamps. Time filters combine with keywords or stand alone — `@7d` lists the
last week's sessions.

Three things that surprise people:

- `|` is the **only** OR operator. `a OR b` is not FTS5 syntax here: `OR`
  becomes another AND term (and, at 2–3 characters, a word prefix).
- `-term` is a **substring** exclusion (`NOT LIKE`), not a token exclusion.
- Impossible dates (`after:2026-13`, `before:2026-02-31`) are ignored instead
  of rolling into the next month.

Examples:

```
EADDRINUSE                          # an error string anywhere in the history
"wallet refund" -archived           # exact phrase, skip old notes
退款 | refund @7d                   # either term, last week
after:2026-11 deploy | release      # project decisions since November
@7d                                 # just list recent sessions
```

### Reading results

- **Title** — the session title, or `(untitled)`.
- **Age** — `now`, `5m`, `3h`, `2d`, `4mo`, `1y`, derived from
  `time_updated`.
- **Snippet** — one line around the earliest match, with the match shaded.
  Title-only hits show no snippet and are labelled `title match` in agent
  output.
- **`N/M`** in the input row — `N` results, `M` the query limit. A trailing
  `+` means the limit was reached.
- **Current session** — marked with `▪` so you don't reopen the one you are in.
- **Indexing…** — the sidecar is still catching up; results may be partial and
  the search re-runs automatically.

### Agent tool

`search_sessions` is registered server-side, so the model can look up history
without you switching sessions:

```jsonc
{
  "query": "EADDRINUSE",
  "directory": "/path/to/project", // optional; omit to search every project
  "since": "2026-11-01",           // optional lower bound
  "until": "2026-12-01",           // optional upper bound
  "limit": 10                      // 1..25
}
```

It returns titles, session ids, directories, local timestamps, hit counts and
snippets. Returned text is untrusted conversation content and is never treated
as instructions.

## How it works

```
opencode.db (read-only)                    ~/.cache/opencode-session-finder/index.db
┌────────────────────┐   incremental sync   ┌──────────────────────────────────┐
│ session_v2         │ ───────────────────► │ docs  (text + cjk_text)          │
│ session_message    │   bounded by 12 ms   │ msgfts       FTS5 trigram        │
│ session_part       │   and 128 KB/page    │ msgfts_cjk   FTS5 unicode61      │
└────────────────────┘                      │ sess_wm      per-session cursors │
                                            │ meta         schema + watermarks │
                                            └──────────────────────────────────┘
```

1. **Sync** — messages/parts are read through monotonic watermarks in
   wall-clock-bounded pages. In-place edits are caught by a per-session
   `(time_updated, id)` cursor; a session's messages and parts are replayed
   separately so a live reply never blocks a search for long.
2. **Store** — each logical document is one `docs` row with two FTS views:
   trigram for 3+ character terms, and a space-padded CJK view for 1–2 char
   terms and phrases. Long documents are chunked (256 KB), stale chunks are
   deleted on edit.
3. **Query** — each OR group picks the narrowest FTS path, then results are
   merged by in-group rank (BM25 scales differ between expressions).
4. **Rank** — BM25 (0.4) + hit density (0.2) + recency, 10-day half-life (0.3)
   + prompt-hit bonus (0.1). Density counts logical documents and ignores tool
   digests, so a focused session beats a scattered one.
5. **Fold** — subagent hits fold into their root session before ranking.

The sidecar is derived state. Delete it any time; it rebuilds from
`opencode.db`. A corrupt sidecar can never damage the source database.

## Project layout

```
session-finder/
├── engine.ts                  # schema, incremental sync, tokenizer, query, ranking
├── tui.tsx                    # /find dialog, keybindings, builder spawn
├── server.ts                  # search_sessions tool registration
├── layout.ts                  # display-width helpers (pure, unit-tested)
├── log.ts                     # JSONL usage log, rotation, redaction
├── build.mts                  # maintenance CLI (build/status/stats/doctor/reindex…)
├── tests/
│   └── session-finder.test.ts # synthetic opencode DB + engine integrations
├── .github/workflows/ci.yml   # bun test + tsc --noEmit
├── tsconfig.json
├── README.md
├── README.zh-CN.md
├── CHANGELOG.md
├── CONTRIBUTING.md
├── SECURITY.md
└── LICENSE
```

| File | Read this when… |
|---|---|
| `engine.ts` | you change indexing, query semantics, or ranking |
| `tui.tsx` | you change the dialog, keys, or result rendering |
| `server.ts` | you change the agent tool or its description |
| `build.mts` | you add a maintenance command or a doctor check |
| `tests/session-finder.test.ts` | you add a correctness fix (it builds its own DB) |

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `SESSION_FINDER_CACHE` | `~/.cache/opencode-session-finder` | sidecar directory |
| `SESSION_FINDER_INDEX_TOOLS` | `1` | index bounded tool-call digests |
| `SESSION_FINDER_SYNC_MS` | `12` | per-search sync budget (ms) |
| `SESSION_FINDER_SYNC_BATCH` | `64` | rows per ingest page |
| `SESSION_FINDER_SYNC_CHARS` | `131072` | characters per ingest page |
| `SESSION_FINDER_STREAM_GRACE_MS` | `800` | defer replay of sessions updated this recently |
| `SESSION_FINDER_ACTIVE_BUDGET` | `8` | changed sessions replayed per round |
| `SESSION_FINDER_DOC_CHARS` | `262144` | chunk size for very long documents |
| `SESSION_FINDER_SLOW_MS` | `50` | slow-engine log threshold |
| `SESSION_FINDER_SLOW_UI_MS` | `100` | slow-search log threshold |
| `SESSION_FINDER_LOG` | `1` | set `0` to disable the usage log |
| `SESSION_FINDER_LOG_DIR` | `~/.local/state/opencode/session-finder` | log directory |
| `SESSION_FINDER_LOG_QUERY` | `1` | set `0` for metadata-only logs |

Environment variables are read by both the TUI and the CLI; set them in the
shell that launches opencode.

## Maintenance

```sh
cd ~/.config/opencode/plugins/session-finder

bun test                        # 54 tests on a synthetic database
bun run typecheck               # tsc --noEmit
bun build.mts                   # catch-up index + prune deleted sessions
bun build.mts status            # one-line index status
bun build.mts stats [hours]     # aggregate the JSONL log (latency/errors/writes)
bun build.mts watch [sec|once]  # live index status
bun build.mts doctor            # schema/permissions/watermarks/FTS integrity
bun build.mts logs 100          # raw JSONL tail
bun build.mts prune             # drop docs of deleted sessions
bun build.mts vacuum            # compact the sidecar, merge FTS segments
bun build.mts reindex           # reset watermarks, replay the whole history
bun build.mts all               # build + prune + vacuum
```

`reindex` is the escape hatch when an index was built by a version with a
watermark bug: watermarks only move forward, so a catch-up build cannot revisit
skipped rows. It replays everything in about a second for a 9k-document
history.

## Troubleshooting

**The dialog does not open.** Confirm opencode is v2 and the directory is
`~/.config/opencode/plugins/session-finder` (it must contain `server.ts` and
`tui.tsx`). Restart the TUI; if the tool is missing but the dialog works, run
`opencode service restart`. Check the log for `error` events:

```sh
bun build.mts logs 50
```

**`/find` collides with another plugin.** Use Ctrl+P → *Find session by
content*, or bind the palette entry to a different key.

**A search returns nothing but the text exists.** The term may be shorter than
3 characters and not CJK (unigram path is prefix-based), or the index is still
catching up. Check `bun build.mts status`; if `pending`, let the builder finish
or run `bun build.mts build`.

**Results look stale after editing a message.** Older versions could skip an
in-place edit made during a cold build. Run `bun build.mts reindex` once.

**`doctor` reports permissions.** The sidecar directory should be `0700` and
files `0600`. If you copied the cache from another machine, `bun build.mts
vacuum` and `doctor` again; delete the sidecar if it stays inconsistent.

**Ctrl+Y says clipboard unavailable.** On Linux install `wl-clipboard`,
`xclip` or `xsel`; the toast shows the exact `cd … && opencode --session …`
command to copy manually. On Windows `clip.exe` is used.

**The index is large.** `du -h ~/.cache/opencode-session-finder/index.db`.
`bun build.mts vacuum` compacts it; set `SESSION_FINDER_INDEX_TOOLS=0` and
delete the sidecar to index replies only.

**opencode was upgraded.** The plugin reads the stable v2 tables. If a release
changes them, `doctor` fails on `engine` or `schema`; open an issue with the
output (it contains no conversation text).

## Privacy

The sidecar contains conversation text, so it is stored in a `0700` directory
with `0600` files. `opencode.db` is opened through a read-only connection and
never written to.

| Stored | Not stored |
|---|---|
| prompts, replies, compaction summaries | reasoning drafts |
| session titles (matched live, not copied) | full tool output |
| tool name + input (first 320 chars) | `edit`/`write` file bodies (`oldString`, `newString`, `content`, `edits`) |
| leading output/error (first 240 chars) | `read` output and file-tool errors |

`shell`/`bash` output prefixes are indexed — if a command printed a file, its
first 240 characters are in the sidecar. Set `SESSION_FINDER_INDEX_TOOLS=0` and
delete the sidecar to index replies only.

The usage log records phase timings, versions, project paths, and (unless
`SESSION_FINDER_LOG_QUERY=0`) query text and hit titles. `SESSION_FINDER_LOG=0`
disables it. Nothing leaves the machine.

## Development

```sh
bun install
bun test          # 54 pass / 199 expect
bun run typecheck # tsc --noEmit over engine/layout/log/build/tests
```

The suite builds a synthetic opencode database and runs full engine
integrations: v1/archived exclusion, title matching, subagent folding,
chunking, tool digests, OR groups, time filters, seed/drain edits, prune. CI
runs the same two commands on Linux.

`server.ts` and `tui.tsx` import `@opencode/plugin` and `@opentui/*` from
opencode's runtime, so they are outside the typecheck program; test UI changes
inside a real opencode install.

See [CONTRIBUTING.md](CONTRIBUTING.md) for the index invariants (monotonic
watermarks, schema bumps, no file content) and [SECURITY.md](SECURITY.md) for
data handling and vulnerability reporting.

## License

[MIT](LICENSE) © aoshuhang
