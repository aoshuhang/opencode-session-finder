# Security policy

## Supported versions

The `main` branch and the latest released tag receive fixes. This is a local
plugin with no server component and no network access.

## Reporting a vulnerability

Please use GitHub's **private vulnerability reporting** (Security → Advisories →
Report a vulnerability) instead of a public issue.

Include the plugin version (`grep PLUGIN_VERSION log.ts`), the opencode version,
your OS, and the smallest reproduction you can share. Never paste a real
`logs.jsonl` or `index.db`, they contain conversation text.

## What the plugin stores

- `opencode.db` is opened through a read-only SQLite connection. The plugin
  cannot modify it.
- `~/.cache/opencode-session-finder/index.db` (override: `SESSION_FINDER_CACHE`)
  holds prompts, replies, compaction summaries and bounded tool-call digests.
  Directory `0700`, files `0600`. Delete it at any time.
- `~/.local/state/opencode/session-finder/logs.jsonl` (override:
  `SESSION_FINDER_LOG_DIR`) holds phase timings, versions, project paths, and
  query text / hit titles unless `SESSION_FINDER_LOG_QUERY=0`.
  `SESSION_FINDER_LOG=0` disables the log entirely.

## Reducing exposure

```sh
SESSION_FINDER_INDEX_TOOLS=0   # index reply text only (delete the sidecar to purge tool docs)
SESSION_FINDER_LOG=0           # no usage log
rm -rf ~/.cache/opencode-session-finder   # delete the index
```

`edit`/`write` input bodies (`oldString`, `newString`, `content`, `edits`),
their error output, and `read` output are never indexed. `shell`/`bash` output
prefixes (first 240 characters) are indexed; do not run a command whose output
you would not want in a local search index if that matters to you.

## Out of scope

- The contents of `opencode.db` itself (managed by opencode).
- Files outside the sidecar and log directories.
