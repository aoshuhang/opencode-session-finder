/**
 * Local usage log for session-finder (JSONL, size-capped, rotated once).
 *
 * One line per event: { ts, pid, v, event, ...fields }. The default location is
 * ~/.local/state/opencode/session-finder; SESSION_FINDER_CACHE isolates tests
 * too. Logging must never break the UI: every failure is swallowed.
 * `SESSION_FINDER_LOG=0` disables it.
 *
 * Covered events:
 *   plugin_setup  — plugin activated, app version, theme mode
 *   command       — /find | /find-all invocation with raw args
 *   page_open     — route mounted: navigation ms, engine/index status
 *   search        — every executed (debounced) query with phase metrics
 *   open          — Enter/Ctrl+O/Ctrl+Y decision and outcome
 *   page_close    — lifetime ms, searches, keystrokes
 *   error         — engine/setup/open failures with context
 *   builder       — background index builder spawn decision
 *   tool_search   — agent-facing search_sessions calls
 *   cli           — build.mts maintenance commands
 */

import { appendFileSync, readFileSync, statSync, renameSync, mkdirSync, chmodSync } from "node:fs"
import { dirname, join } from "node:path"
import { homedir } from "node:os"
import { sidecarPath } from "./engine.ts"

export const PLUGIN_VERSION = "0.6.1"

const MAX_LOG_BYTES = 1_048_576
const MAX_ROTATED = 2

/**
 * Default: the opencode state directory. Query text and hit titles are user
 * content, so a synced folder (Desktop, iCloud) is not a safe default.
 */
export function logDir(): string {
  if (process.env.SESSION_FINDER_LOG_DIR) return process.env.SESSION_FINDER_LOG_DIR
  const state = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state")
  return join(state, "opencode", "session-finder")
}

export function logPath(): string {
  return join(logDir(), "logs.jsonl")
}

/** Query text and hit titles are user content; allow a metadata-only log. */
export function logContentEnabled(): boolean {
  return process.env.SESSION_FINDER_LOG_QUERY !== "0"
}

/** Process memory, cheap enough for lifecycle/search events. */
export function memFields(): { rssMb: number; heapMb: number } {
  const usage = process.memoryUsage()
  return { rssMb: +(usage.rss / 1_048_576).toFixed(1), heapMb: +(usage.heapUsed / 1_048_576).toFixed(1) }
}

/** Log-safe query fields: truncation + one-switch redaction. */
export function queryFields(query: string): { q?: string; qLen: number } {
  return logContentEnabled() ? { q: query.slice(0, 120), qLen: [...query].length } : { qLen: [...query].length }
}

/** Fallback next to the sidecar, for headless machines or an unwritable state dir. */
function fallbackLogPath(): string {
  return join(dirname(sidecarPath()), "logs.jsonl")
}

// A log event is written on every search, so the hot path avoids re-stat-ing
// what it already knows: directories are prepared once per process and the
// file size is cached between appends (other writers can only make the
// rotation trigger early or late by a few KB; the next process re-stats).
const readyDirs = new Set<string>()
const cachedSizes = new Map<string, number>()

export function logEvent(event: string, fields: Record<string, unknown> = {}): void {
  if (process.env.SESSION_FINDER_LOG === "0") return
  const payload = JSON.stringify({ ts: new Date().toISOString(), pid: process.pid, v: PLUGIN_VERSION, event, ...fields })
  const line = payload + "\n"
  for (const path of [logPath(), fallbackLogPath()]) {
    const dir = dirname(path)
    try {
      if (!readyDirs.has(dir)) {
        let existed = true
        try {
          statSync(dir)
        } catch {
          existed = false
        }
        mkdirSync(dir, { recursive: true })
        // Tighten only the default directory or one we just created. A
        // user-specified SESSION_FINDER_LOG_DIR may be a shared/synced folder,
        // and silently chmod-ing it to 0700 is an unexpected side effect.
        if (!existed || !process.env.SESSION_FINDER_LOG_DIR) {
          try {
            chmodSync(dir, 0o700)
          } catch {
            /* best-effort */
          }
        }
        readyDirs.add(dir)
      }
      let size = cachedSizes.get(path)
      if (size === undefined) {
        try {
          size = statSync(path).size
        } catch {
          size = 0
        }
      }
      if (size > MAX_LOG_BYTES) {
        for (let index = MAX_ROTATED; index >= 1; index--) {
          const from = index === 1 ? path : `${path}.${index - 1}`
          const to = `${path}.${index}`
          try {
            renameSync(from, to)
          } catch {
            /* missing rotation target */
          }
        }
        size = 0
      }
      appendFileSync(path, line)
      cachedSizes.set(path, size + Buffer.byteLength(line))
      try {
        chmodSync(path, 0o600)
      } catch {
        /* best-effort */
      }
      return
    } catch {
      // The directory may have been removed since it was cached; forget it so
      // the next event retries, then fall through to the fallback location.
      readyDirs.delete(dir)
      cachedSizes.delete(path)
    }
  }
}

/** All log lines in chronological order, including rotated files. */
export function readLogAll(): string[] {
  const roots = [logPath(), fallbackLogPath()]
  const files: string[] = []
  for (const root of roots) {
    for (let index = MAX_ROTATED; index >= 1; index--) files.push(`${root}.${index}`)
    files.push(root)
  }
  const seen = new Set<string>()
  const lines: string[] = []
  for (const file of files) {
    if (seen.has(file)) continue
    seen.add(file)
    try {
      const text = readFileSync(file, "utf8")
      for (const line of text.split("\n")) if (line.trim()) lines.push(line)
    } catch {
      /* file missing */
    }
  }
  return lines
}

/** Tail the log for build.mts / manual debugging. */
export function readLogTail(lines: number): string[] {
  return readLogAll().slice(-lines)
}
