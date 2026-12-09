# Changelog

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
