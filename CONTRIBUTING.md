# Contributing

## Setup

- Bun 1.4+ (`bun --version`)
- opencode v2 for manual testing; the test suite does not need it
- Node types come from `@types/bun`, installed by `bun install`

```sh
bun install
bun test          # 54 tests, synthetic opencode database
bun run typecheck # tsc --noEmit (engine/layout/log/build/tests)
```

`server.ts` and `tui.tsx` import `@opencode/plugin` and `@opentui/*` from
opencode's runtime, so they are outside the typecheck program. Test UI changes
inside a real opencode install before sending a PR.

## Layout

| File | Responsibility |
|---|---|
| `engine.ts` | SQLite schema, incremental sync, query parsing, ranking, agent formatting |
| `layout.ts` | display-width helpers (pure, unit-tested) |
| `log.ts` | JSONL usage log, rotation, redaction |
| `tui.tsx` | `/find` dialog, keybindings, background builder spawn |
| `server.ts` | `search_sessions` tool registration |
| `build.mts` | maintenance CLI (`build`, `status`, `stats`, `doctor`, `reindex`, …) |

## Rules that keep the index correct

1. **Watermarks are monotonic.** `meta.wm_msg`, `wm_part_rowid` and
   `sess_wm.time_updated` only move forward. If you change what a stage scans,
   make sure rows edited in place (same `time_created`/`rowid`, newer
   `time_updated`) are still reachable. `hasSessionWork` and
   `ingestChangedBatch` must use identical predicates.
2. **Schema changes bump `SCHEMA_VERSION`.** `openEngine` drops and recreates
   the sidecar on mismatch. Mention the one-time rebuild in `CHANGELOG.md`.
3. **`replaceDoc` upserts, never appends.** Streaming replies rewrite the same
   document; an edit that empties a message must `removeDocKey` the old text.
4. **Stay inside the sync budget.** `SESSION_FINDER_SYNC_MS` (12 ms) and
   `SESSION_FINDER_SYNC_CHARS` bound every page; a single huge document may
   overshoot, a page must not.
5. **No file content in the index.** Tool digests strip `oldString`,
   `newString`, `content`, `edits`, drop file-tool errors and `read` output.
   Any new tool field needs the same treatment plus a test.
6. **Prepared statements come from `stmt()`.** Do not call
   `engine.db.prepare` in a row loop.
7. **Queries fail loudly.** A failing title/recent query must return
   `ok:false` + `error`; never an empty list that looks like "no matches".

## Style

- Two-space indent, no semicolons, double quotes, `const` by default. Match the
  surrounding file.
- Comments explain *why* (measured numbers, planner behaviour, race windows),
  not *what*.
- Commit messages: imperative subject, body explains the failure mode.
- Add a test for every correctness fix; `tests/session-finder.test.ts` builds
  its own opencode database and needs no fixtures.

## Pull requests

Run `bun test && bun run typecheck`. Mention the opencode version you tested the
TUI against. Keep changes to ranking or schema in their own PR so the ranking
change is visible in the diff.
