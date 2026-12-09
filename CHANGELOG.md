# Changelog

## 0.6.2

Cross-platform storage fix; index schema stays 11 (no rebuild).

- **Linux: the plugin could not open the history at all.** `openEngine` attached
  `opencode.db` as `file:...?mode=ro`, which relies on SQLite URI filenames.
  Bun enables them on macOS but not in every Linux build, so `ATTACH` failed
  with `unable to open database` and every search returned an engine error.
  The source is now opened through its own read-only connection
  (`new Database(path, { readonly: true })`); no URI, no `ATTACH`.
- The sidecar keeps a separate writable connection. All cross-database joins
  were removed: scope, archived state and time bounds are applied in JS from
  the session metadata index, and `prune`/`doctor` compare live ids in JS.
- Fixed a watermark/cursor conflation introduced during the split: the
  session's `time_updated` and the indexed watermark are distinct fields, and
  comparing the former as the latter made seeded sessions look permanently
  pending (a build loop that never converged). Regression test added.
- FTS queries no longer join `session_v2`, so the hot search path got
  slightly cheaper; `bun build.mts reindex` on a 9k-document history takes
  about 2 s.
- A busy sidecar during `openEngine` is reported as `database is locked`
  instead of a half-open engine (unchanged behaviour, verified by `doctor`).

## 0.6.1

Correctness, privacy and packaging pass; index schema stays 11 (no rebuild).

- **Fixed a watermark bug**: a message edited after `seedSessions()` but before
  the session's first part replay was never re-indexed — its `time_created`
  never changes, so the global scan skipped it, and the session watermark had
  already moved past its `time_updated`. `hasSessionWork()` and the changed-
  session select now keep a session eligible while `stage='msg'` and
  `msg_t < time_updated`, so the delta is replayed. Regression test included.
  Existing indexes may still miss such rows; run `bun build.mts reindex`.
- **Density ignores tool digests**: the denominator counts only
  user/assistant/compaction/part documents, so shell-heavy sessions are no
  longer buried (tool docs were 64% of a real index). New
  `docs_session_kind_idx` keeps the lookup a covering range scan.
- **File content is stripped from tool digests**: `oldString`, `newString`,
  `content` and `edits` are removed from tool input, and `read` output is not
  indexed at all. `shell` output prefixes remain searchable and are documented
  as such. New tests assert the stripping.
- Query failures in the title and recent-list paths return `ok:false` with the
  error instead of an empty list that looks like "no matches".
- Title matches now fetch 100 rows per OR group (was 20, below the UI cap, so
  they were truncated silently).
- Invalid calendar filters (`after:2026-13`, `before:2026-02-31`) are rejected
  instead of rolling into the next month/year.
- Chunking keeps the paragraph separators, so indexed text matches the message
  body at chunk boundaries.
- `prune` also clears `sess_wm`/`sess_docs` rows of sessions that never
  produced a document.
- `tool_error` truncates at 240 characters like the README always said (was
  using the 320-character input limit).
- Title-only agent hits print `title match` instead of `0 hits`.
- New `bun build.mts reindex` command and `bun run typecheck` script;
  `tsconfig.json` + GitHub Actions CI; 13 `tsc --strict` errors fixed
  (`bun:sqlite` `prepare` generics, `resolveDbPath` candidates, `build.mts`
  row types).
- README: requirements section (opencode v2, Bun 1.4+), accurate privacy
  section, `-term` is a substring exclusion, and `OR` is not FTS5 syntax.

## 0.6.0

Feature release; index schema 11 (transparent one-time rebuild).

- **OR queries**: `a | b` unions groups; each group is still AND. Groups may
  mix trigram and unigram FTS paths, and results are merged by within-group
  rank so BM25 scales from different expressions stay comparable.
- **Time filters**: `after:2026-11`, `before:2026-12-01`, `@7d`/`@12h`/`@30m`.
  Bare filters list recent sessions in range. `search_sessions` gained
  `since`/`until` parameters.
- **Tool-call digests are indexed**: tool name, input (first 320 chars), and
  the leading output/error (first 240 chars). Toggle with
  `SESSION_FINDER_INDEX_TOOLS=0`.
- **100 results** (was 50) with a limit reported to the UI.
- **Age labels** in the result list (`now`, `3h`, `2d`, `1mo`) and local-time
  timestamps in agent output (was UTC).
- **Sync budgeting**: 64-row pages plus a 128 KB character budget per page, so
  a crawl through huge pasted documents no longer blocks a search for ~70 ms.
- **Streaming grace**: sessions updated in the last 800 ms skip per-session
  replay, avoiding repeated rewrites of a live reply on every keystroke.
- **Faster backlog catch-up**: the background builder starts at 800 unindexed
  rows (was 3000).
- **Density counts logical documents** (`chunk_idx`/`docs`); a multi-chunk
  paste no longer inflates the hit-density signal.
- **Statement cache split** into fixed sync statements and a small search pool.
- **Log write path** caches prepared directories and file size, cutting four
  syscalls per event while keeping rotation and permissions intact.
- Fixed a watermark bug where a message edited between seeding and the
  per-session part replay could be skipped forever.
- Seed replay is never deferred by the streaming grace window.

## 0.5.4

Correctness and robustness pass on the SQLite engine (18 fixes), including:
- cold-build seed race for in-place streaming parts;
- v1 text parts no longer keep `pending` true forever;
- invalid JSON parts no longer poison the engine;
- control characters and lone surrogates no longer break FTS queries;
- read-only attach via `pathToFileURL` (paths with `?`/`#`, Windows drives);
- busy handling reports pending work and retries instead of failing;
- broad single-CJK queries sample newest 500 rows instead of full BM25;
- long documents windowed near the match instead of normalizing the whole doc;
- keyset pagination for the recent list; prune throttled to 6 h;
- VACUUM also optimizes FTS segments.

## 0.5.3

- Per-session cursors page through very large sessions instead of re-reading
  them in one blocking pass.
- Cheap row-count/index probes replace full-index scans in the sync path.

## 0.5.2

- Performance pass: prepared-statement reuse, covering-index probes, chunked
  long documents, index range lookups instead of `LIKE` scans.

## 0.5.1

- Result count line, tokenized highlight terms, dialog layout refinements.

## 0.5.0

- Initial release: `/find` dialog, trigram + CJK-unigram FTS sidecar,
  subagent folding, `search_sessions` tool.
