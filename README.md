# session-finder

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
  error" is answerable. Full tool output is never indexed (see Privacy).

## Install

opencode v2 discovers plugins in `~/.config/opencode/plugins/`. Clone this
repository there:

```sh
git clone https://github.com/<you>/opencode-session-finder \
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
| `-archived` | exclude documents/titles containing the word |
| `refund \| wallet` | OR: either group may match |
| `after:2026-11` | sessions updated in/after local November 2026 |
| `before:2026-12-01` | sessions updated up to the end of that day |
| `@7d`, `@12h`, `@30m` | sessions updated in the last 7 days / 12 hours / 30 minutes |

Dates accept `YYYY`, `YYYY-MM`, `YYYY-MM-DD` (local time) and full ISO
timestamps. Time modifiers combine with keywords or stand alone (`@7d` lists
recent sessions from the last week).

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
chunks counts once), so a few hits in a focused session outrank scattered hits
in a huge one. Subagent hits are folded into the root before ranking.

## What is indexed

- v2 sessions only (`session_v2.version` `2.x`); v1-era and archived sessions
  never surface.
- Prompts, assistant reply text, compaction summaries, session titles.
- Tool parts as **bounded digests**: tool name, input JSON (first 320 chars),
  leading output text and error (first 240 chars). Set
  `SESSION_FINDER_INDEX_TOOLS=0` to index reply text only; existing tool docs
  require an index rebuild to disappear (delete the sidecar).
- Not indexed: reasoning drafts, full tool output, file contents.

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
bun build.mts all              # build + prune + vacuum
```

The usage log lives at `~/.local/state/opencode/session-finder/logs.jsonl`
(rotated at 1 MB, two generations, `0600`). It records phase timings,
versions, and — unless `SESSION_FINDER_LOG_QUERY=0` — query text and hit
titles. Nothing leaves the machine.

## Development

Requires Bun. The test suite builds a synthetic opencode database and runs
full engine integrations (v1/archived exclusion, title matching, subagent
folding, chunking, tool digests, OR groups, time filters, prune):

```sh
bun test
```

Layout: `engine.ts` (index + query), `tui.tsx` (dialog), `server.ts`
(`search_sessions` tool), `layout.ts` (display-width helpers), `log.ts`
(JSONL usage log), `build.mts` (maintenance CLI).

## License

MIT
