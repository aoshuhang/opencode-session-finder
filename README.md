# session-finder

[![ci](https://github.com/aoshuhang/opencode-session-finder/actions/workflows/ci.yml/badge.svg)](https://github.com/aoshuhang/opencode-session-finder/actions/workflows/ci.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![bun](https://img.shields.io/badge/bun-%E2%89%A51.4-black)](https://bun.sh)

Content search over your opencode v2 session history. `/sessions` browses by
title; this plugin finds the conversation you half-remember by what was said
in it — your prompts, the assistant's replies, compaction summaries, titles,
and bounded tool-call digests.

Runs entirely on your machine. The index is a derived SQLite FTS5 sidecar; the
live `opencode.db` is opened read-only.

## Features

- **`/find [keywords]`** — search sessions in the current directory.
  **`/find-all`** — search every project.
- Type `/fin` and press Enter once: the dialog opens directly, no need to
  complete the command first.
- **Ctrl+P** command palette → *Find session by content*.
- Results show title, an age label (`now`, `3h`, `2d`, `1mo`), and a one-line
  snippet with the match highlighted.
- **Subagent folding** — subagent hits roll up into their root session, so
  sub-task chatter never floods the list.
- **Chinese/Japanese/Korean aware** — trigram FTS for words of 3+ characters;
  a unigram side index for 1–2 character terms and exact quoted phrases.
- **Agent tool** — `search_sessions` lets the model search history on its own
  ("how did we fix this last time?").
- **Tool-call digests** — tool name, input arguments, and the leading lines of
  output/error are searchable, so "which session ran that command / hit that
  error" is answerable. File contents are excluded (see Privacy).

## Requirements

- opencode **v2** (developed and tested against 2.4.x–2.5.x). The plugin reads
  the v2 SQLite storage (`session_v2`, `session_message`, `session_part`).
- Bun **1.4+** on the machine running opencode (the TUI and the maintenance
  CLI both use `bun:sqlite`).
- macOS, Linux or Windows.

## Install

opencode v2 discovers plugins in `~/.config/opencode/plugins/`. Clone this
repository there:

```sh
mkdir -p ~/.config/opencode/plugins
git clone https://github.com/aoshuhang/opencode-session-finder \
  ~/.config/opencode/plugins/session-finder
```

Restart the opencode TUI. The index is built lazily on first open; for a large
history, pre-build it:

```sh
cd ~/.config/opencode/plugins/session-finder
bun build.mts build
```

The background builder is spawned automatically when the backlog is large.
Changes to `tui.tsx`/`engine.ts` hot-reload; changes to `server.ts` need
`opencode service restart`.

## Query syntax

| Syntax | Meaning |
|---|---|
| `wallet refund` | both words must appear (AND) |
| `"wallet refund"` | exact adjacent phrase |
| `-archived` | exclude documents/titles containing the substring (ASCII case-insensitive) |
| `refund \| wallet` | OR: either group may match |
| `after:2026-11` | sessions updated in/after local November 2026 |
| `before:2026-12-01` | sessions updated up to the end of that day |
| `@7d`, `@12h`, `@30m` | sessions updated in the last 7 days / 12 hours / 30 minutes |

Dates accept `YYYY`, `YYYY-MM`, `YYYY-MM-DD` (local time) and full ISO
timestamps. Time modifiers combine with keywords or stand alone (`@7d` lists
recent sessions from the last week). Impossible calendar values
(`after:2026-13`, `before:2026-02-31`) are ignored rather than rolled over.

`|` is the only OR operator. A literal `OR` between words is treated as another
AND term (and, for 2–3 characters, as a word prefix), so `a OR b` searches for
documents containing `a`, an `or…` token, and `b` — it is not FTS5 syntax.

### Dialog keys

| Key | Action |
|---|---|
| ↑↓ / Ctrl+P / Ctrl+N | move; PgUp/PgDn page; Home/End jump |
| Ctrl+A | toggle current directory / all projects (keeps the query) |
| Enter / click | open the session (same directory navigates; cross-directory uses a tab, or copies a resume command) |
| Ctrl+O | open in a background tab |
| Ctrl+Y | copy `cd '<dir>' && opencode --session '<id>'` |
| Esc | close |

Navigation and submit reuse opencode's `dialog.select.*` keybindings.

## Ranking

Score = BM25 (0.4) + hit density (0.2) + recency with a 10-day half-life (0.3)
+ prompt-hit bonus (0.1). Density uses logical documents (a message split into
chunks counts once) and ignores tool-call digests, so a shell-heavy session is
not penalised for its tool history: a few hits in a focused session outrank
scattered hits in a huge one. Subagent hits are folded into the root before
ranking.

## What is indexed

- v2 sessions only (`session_v2.version` `2.x`); v1-era and archived sessions
  never surface.
- Prompts, assistant reply text and compaction summaries. Session titles are
  matched directly against the live `session_v2` table (not stored in the
  sidecar), so a renamed title is picked up immediately.
- Tool parts as **bounded digests**: tool name, input JSON (first 320 chars),
  leading output text and error (first 240 chars). File contents are stripped
  from the digest: `oldString`/`newString`/`content`/`edits` are removed from
  tool input, and the output of `read` is never indexed. Set
  `SESSION_FINDER_INDEX_TOOLS=0` to index reply text only; existing tool docs
  require an index rebuild to disappear (delete the sidecar).
- Not indexed: reasoning drafts, full tool output, and the file contents that
  `read`, `edit` or `write` move around.

## Privacy

The index contains conversation text. It is stored in a `0700` directory with
`0600` files, and `opencode.db` is never written to.

What the sidecar can contain, and how to narrow it:

- Prompts, replies, compaction summaries, titles.
- Tool digests: tool name, the first 320 characters of the tool input (file
  bodies removed from `edit`/`write`/`multiedit`, `read` output dropped), and
  the first 240 characters of output/error for other tools. A `shell`/`bash`
  digest therefore includes the head of that command's output — including
  whatever the command printed. Set `SESSION_FINDER_INDEX_TOOLS=0` and delete
  the sidecar to index replies only.
- The usage log records query text and hit titles unless
  `SESSION_FINDER_LOG_QUERY=0`; it also records project paths. Set
  `SESSION_FINDER_LOG=0` to disable logging entirely.

Nothing leaves the machine. Deleting the sidecar is always safe; it is
rebuilt from `opencode.db`.

## Index & storage

- Sidecar: `~/.cache/opencode-session-finder/index.db` (override with
  `SESSION_FINDER_CACHE`). Delete it any time; it rebuilds.
- Live database is attached read-only via `?mode=ro`; a bad sidecar can never
  damage `opencode.db`.
- Sidecar directory `0700`, files `0600`. It contains conversation text.
- Incremental sync is wall-clock bounded (default 12 ms per search) and
  character bounded, so a search never stalls on a cold index. A large backlog
  is drained by a background builder process (`build.mts build`).
- Sessions updated in the last 800 ms are treated as still streaming; their
  per-session replay is deferred so a live reply is not rewritten on every
  keystroke. The global scan still indexes them.

## Agent tool

`search_sessions` is registered server-side:

```jsonc
{
  "query": "EADDRINUSE",
  "directory": "/path/to/project", // optional; omit to search every project
  "since": "2026-11-01",           // optional lower bound
  "until": "2026-12-01",           // optional upper bound
  "limit": 10
}
```

It returns titles, session ids, directories, local timestamps, hit counts and
snippets. Returned content is treated as untrusted conversation text, never as
instructions.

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
| `SESSION_FINDER_LOG_QUERY` | `1` | set `0` for metadata-only logs (no query text/titles) |

## Maintenance

```sh
cd ~/.config/opencode/plugins/session-finder
bun test                       # unit + synthetic-database integration tests
bun build.mts                  # catch-up index + prune deleted sessions
bun build.mts status           # one-line index status
bun build.mts stats [hours]    # aggregate the JSONL log (latency/errors/writes)
bun build.mts watch [sec|once] # live index status
bun build.mts doctor           # schema/permissions/watermarks/FTS integrity
bun build.mts logs 100         # raw JSONL tail
bun build.mts prune            # drop docs of deleted sessions
bun build.mts vacuum           # compact the sidecar, merge FTS segments
bun build.mts reindex          # reset watermarks and replay the whole history
bun build.mts all              # build + prune + vacuum
```

The usage log lives at `~/.local/state/opencode/session-finder/logs.jsonl`
(rotated at 1 MB, two generations, `0600`). It records phase timings,
versions, project paths, and — unless `SESSION_FINDER_LOG_QUERY=0` — query
text and hit titles. Nothing leaves the machine.

`reindex` is the escape hatch for an index built by a version with a watermark
bug: watermarks only move forward, so a catch-up build cannot revisit skipped
rows. It resets `sess_wm`, `wm_msg`, `wm_part_rowid` and `sess_seeded`, then
replays everything (about a second for a 9k-document history).

## Development

Requires Bun. The test suite builds a synthetic opencode database and runs
full engine integrations (v1/archived exclusion, title matching, subagent
folding, chunking, tool digests, OR groups, time filters, seed/drain edits,
prune):

```sh
bun install
bun test
bun run typecheck   # tsc --noEmit over engine/layout/log/build/tests
```

CI runs the same two commands on every push and pull request. `server.ts` and
`tui.tsx` import `@opencode/plugin` and `@opentui/*` from opencode's runtime,
so types for those two files are only available inside a running opencode
install. See `CONTRIBUTING.md` for the index invariants and `SECURITY.md` for
the data-handling guarantees.

Layout: `engine.ts` (index + query), `tui.tsx` (dialog), `server.ts`
(`search_sessions` tool), `layout.ts` (display-width helpers), `log.ts`
(JSONL usage log), `build.mts` (maintenance CLI).

## License

MIT
