// session-finder index maintenance + observability.
//
//   bun build.mts            cold-build / catch-up the FTS index, then prune
//   bun build.mts status     one-line index status
//   bun build.mts stats [h]  aggregate the JSONL usage log (h = last N hours)
//   bun build.mts watch [s]  refresh status every s seconds (default 2; "once")
//   bun build.mts doctor     consistency / permissions / watermark checks
//   bun build.mts logs [n]   tail the raw JSONL log
//   bun build.mts prune      drop docs of deleted/non-v2 sessions (archived are kept)
//   bun build.mts vacuum     compact the sidecar and merge FTS segments
//   bun build.mts reindex    drop every watermark and replay the whole history
//   bun build.mts all        build + prune + vacuum
//
// The TUI syncs incrementally on its own; this script matters after wiping
// the cache, for space reclamation, and for the background builder the TUI
// spawns when the backlog is large.

import { existsSync, statSync } from "node:fs"
import { dirname } from "node:path"
import {
  buildAll,
  engineInfo,
  engineStatus,
  openEngine,
  pruneIndex,
  SCHEMA_VERSION,
  syncSnapshot,
  vacuumIndex,
} from "./engine.ts"
import { logEvent, logPath, readLogAll, readLogTail } from "./log.ts"

const command = process.argv[2] ?? "build"
const startedAt = performance.now()

type Event = Record<string, any>

function readEvents(): Event[] {
  const rows: Event[] = []
  for (const line of readLogAll()) {
    try {
      const parsed = JSON.parse(line)
      if (parsed && typeof parsed === "object") rows.push(parsed as Event)
    } catch {
      /* skip torn line */
    }
  }
  return rows
}

/** Only the tail is needed by `watch`; avoid parsing the whole log every tick. */
function readRecentEvents(limit = 200): Event[] {
  const rows: Event[] = []
  for (const line of readLogTail(limit)) {
    try {
      const parsed = JSON.parse(line)
      if (parsed && typeof parsed === "object") rows.push(parsed as Event)
    } catch {
      /* skip torn line */
    }
  }
  return rows
}

function num(value: unknown): number {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

function percentile(values: number[], p: number): number {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))
  return sorted[index]
}

function avg(values: number[]): number {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0
}

function fmt(value: number, digits = 1): string {
  return Number.isFinite(value) ? value.toFixed(digits).replace(/\.0+$/, "") : "0"
}

function ms(values: number[]): string {
  if (!values.length) return "n=0"
  return `n=${values.length} p50=${fmt(percentile(values, 0.5))} p95=${fmt(percentile(values, 0.95))} max=${fmt(
    Math.max(...values),
  )}ms`
}

function filterSince(events: Event[], hours: number): Event[] {
  if (!(hours > 0)) return events
  const cutoff = Date.now() - hours * 3_600_000
  return events.filter((event) => {
    const t = Date.parse(String(event.ts ?? ""))
    return Number.isFinite(t) && t >= cutoff
  })
}

/** Aggregate the JSONL log without printing user content. */
function showStats(hours: number): void {
  const all = readEvents()
  const events = filterSince(all, hours)
  const byEvent = new Map<string, number>()
  for (const event of events) byEvent.set(String(event.event), (byEvent.get(String(event.event)) ?? 0) + 1)

  const searches = events.filter((event) => event.event === "search")
  const opens = events.filter((event) => event.event === "open")
  const tools = events.filter((event) => event.event === "tool_search")
  const syncs = events.filter((event) => event.event === "sync")
  const opensByAction = new Map<string, number>()
  for (const event of opens) opensByAction.set(String(event.action), (opensByAction.get(String(event.action)) ?? 0) + 1)

  const errors = events.filter((event) => event.event === "error")
  const slow = events.filter((event) => event.event === "slow")
  const builderExits = events.filter((event) => event.event === "builder_exit")
  const pageOpens = events.filter((event) => event.event === "page_open")

  console.log(`window: ${hours > 0 ? `last ${hours}h` : "all"} · events=${events.length}/${all.length}`)
  console.log(
    `events: ${[...byEvent.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([name, count]) => `${name}=${count}`)
      .join(" ")}`,
  )
  console.log(`search: ${ms(searches.map((event) => num(event.totalMs)))}${searches.length ? "" : " (no dialog search in window)"}`)
  console.log(
    `  phases: sync=${ms(searches.map((event) => num(event.syncMs)))} query=${ms(
      searches.map((event) => num(event.queryMs)),
    )} group=${ms(searches.map((event) => num(event.groupMs)))}`,
  )
  console.log(`  hits: avg=${fmt(avg(searches.map((event) => num(event.hits))))} · slow=${slow.length}`)
  console.log(
    `  terms: avg=${fmt(avg(searches.map((event) => num(event.terms))))} phrases=${searches.reduce(
      (sum, event) => sum + num(event.phrases),
      0,
    )}`,
  )
  console.log(
    `  health: pending=${searches.filter((event) => event.pending).length} capped=${
      searches.filter((event) => event.capped).length
    } metaHit=${searches.filter((event) => event.metaHit).length}`,
  )
  const paths = new Map<string, number>()
  for (const event of searches) paths.set(String(event.path ?? "none"), (paths.get(String(event.path ?? "none")) ?? 0) + 1)
  console.log(`  paths: ${[...paths.entries()].map(([name, count]) => `${name}=${count}`).join(" ") || "-"}`)
  console.log(`page_open: nav=${ms(pageOpens.map((event) => num(event.navMs)))}`)
  const engineOpens = events.filter((event) => event.event === "engine_open")
  console.log(`engine_open: ${ms(engineOpens.map((event) => num(event.openMs)))}`)
  const closes = events.filter((event) => event.event === "page_close")
  if (closes.length) {
    console.log(
      `dialog: n=${closes.length} lifetime=${ms(closes.map((event) => num(event.lifetimeMs)))} searches=avg ${fmt(
        avg(closes.map((event) => num(event.searches))),
      )} keys=avg ${fmt(avg(closes.map((event) => num(event.keystrokes))))} slow=${closes.reduce(
        (sum, event) => sum + num(event.slowSearches),
        0,
      )} errors=${closes.reduce((sum, event) => sum + num(event.errors), 0)} firstResult=${ms(
        closes.map((event) => num(event.firstResultMs)).filter(Boolean),
      )}`,
    )
  }
  console.log(`tool_search: ${ms(tools.map((event) => num(event.ms)))}`)
  console.log(
    `sync: n=${syncs.length} docs+=${
      syncs.reduce((sum, event) => sum + num(event.docsWritten), 0)
    } updates=${syncs.reduce((sum, event) => sum + num(event.docUpdates), 0)} deletes=${
      syncs.reduce((sum, event) => sum + num(event.docDeletes), 0)
    } busy=${syncs.filter((event) => event.busy).length} partReset=${
      syncs.filter((event) => event.partReset).length
    } lastBacklog=${syncs.length ? num(syncs[syncs.length - 1].backlog) : 0}`,
  )
  console.log(
    `builder: exits=${builderExits.length} failed=${builderExits.filter((event) => num(event.code) !== 0).length}`,
  )
  console.log(
    `open: ${[...opensByAction.entries()].map(([name, count]) => `${name}=${count}`).join(" ") || "-"}`,
  )
  if (errors.length) {
    console.log(`errors: ${errors.length}`)
    for (const event of errors.slice(-5)) {
      console.log(`  ${event.ts} ${event.where ?? "?"}: ${String(event.message ?? "").slice(0, 140)}`)
    }
  } else {
    console.log("errors: 0")
  }
  if (all.length > events.length) console.log(`note: ${all.length - events.length} event(s) outside the window`)
}

function check(label: string, ok: boolean, detail: string, warns: { count: number; fatal: number }, fatal = false): void {
  if (!ok) {
    warns.count++
    if (fatal) warns.fatal++
  }
  console.log(`${ok ? "[PASS]" : fatal ? "[FAIL]" : "[WARN]"} ${label}${detail ? `: ${detail}` : ""}`)
}

function commandVersion(cmd: string[]): string {
  try {
    const result = Bun.spawnSync({ cmd, stdout: "pipe", stderr: "ignore" })
    return result.stdout.toString().trim() || "?"
  } catch {
    return "?"
  }
}

/** Consistency, permissions and watermark checks. */
function showDoctor(): void {
  const warns = { count: 0, fatal: 0 }
  console.log(`session-finder doctor · ${new Date().toISOString()}`)
  console.log(
    `runtime: bun=${Bun.version} opencode=${commandVersion(["opencode", "--version"])} ${process.platform}/${process.arch} node=${process.version}`,
  )
  console.log(`log: ${logPath()} (${existsSync(logPath()) ? statSync(logPath()).size : 0} bytes)`)

  const overrides = Object.keys(process.env)
    .filter((key) => key.startsWith("SESSION_FINDER_"))
    .sort()
  console.log(`env: ${overrides.length ? overrides.join(", ") : "defaults"}`)

  const engine = openEngine()
  const info = engineInfo(engine)
  check("engine", info.ok, info.error ?? info.source, warns, true)
  if (!info.ok) {
    console.log(`\nresult: ${warns.count} warning(s), ${warns.fatal} fatal`)
    process.exitCode = 1
    return
  }

  check("schema", info.schema === SCHEMA_VERSION, `${info.schema} (expected ${SCHEMA_VERSION})`, warns, true)
  check("docs", info.docs > 0, `${info.docs} docs · ${info.sessions} sessions`, warns, true)
  check("sync", !info.pending, info.pending ? `pending, backlog ~${info.backlog}` : "idle", warns)
  check("sidecar", info.sidecarBytes > 0, `${fmt(info.sidecarBytes / 1_048_576, 2)} MB`, warns)
  check("wal", info.walBytes < 64 * 1_048_576, `${fmt(info.walBytes / 1_048_576, 2)} MB`, warns)

  const sideDir = dirname(info.sidecar)
  try {
    const mode = statSync(sideDir).mode & 0o777
    check("sidecar-perms", mode === 0o700, mode.toString(8), warns)
  } catch {
    check("sidecar-perms", false, "unreadable", warns)
  }
  try {
    const mode = statSync(info.sidecar).mode & 0o777
    check("index-perms", mode === 0o600, mode.toString(8), warns)
  } catch {
    check("index-perms", false, "missing", warns)
  }
  try {
    const dir = statSync(dirname(logPath())).mode & 0o777
    check("log-dir-perms", dir === 0o700, dir.toString(8), warns)
  } catch {
    check("log-dir-perms", false, "missing", warns)
  }
  try {
    const file = statSync(logPath()).mode & 0o777
    check("log-perms", file === 0o600, file.toString(8), warns)
  } catch {
    check("log-perms", false, "missing", warns)
  }
  try {
    const bytes = statSync(logPath()).size
    check("log-size", bytes < 4 * 1_048_576, `${fmt(bytes / 1024, 1)} KB`, warns)
  } catch {
    check("log-size", false, "missing", warns)
  }

  try {
    // Live ids are in the read-only source connection; compare in JS.
    const live = new Set(
      (engine.src.prepare("SELECT id FROM session_v2 WHERE version LIKE '2.%'").all() as Array<{ id: string }>).map(
        (row) => row.id,
      ),
    )
    const known = engine.db
      .prepare(
        `SELECT DISTINCT session_id FROM (
           SELECT session_id FROM sess_docs
           UNION SELECT session_id FROM sess_wm
         )`,
      )
      .all() as Array<{ session_id: string }>
    const stale = known.filter((row) => !live.has(row.session_id)).length
    check("stale-sessions", stale === 0, `${stale} stale`, warns)
  } catch (error) {
    check("stale-sessions", false, String(error), warns)
  }
  try {
    const cursors = num(
      (engine.db
        .prepare(
          `SELECT COUNT(*) AS c FROM sess_wm w
           WHERE w.stage NOT IN ('msg','part')
              OR w.msg_t < 0 OR w.part_t < 0 OR w.part_ord < -1`,
        )
        .get() as { c: number } | undefined)?.c,
    )
    check("sync-cursors", cursors === 0, `${cursors} malformed`, warns)
  } catch (error) {
    check("sync-cursors", false, String(error), warns)
  }
  try {
    const live = new Set(
      (engine.src.prepare("SELECT id FROM session_v2 WHERE version LIKE '2.%'").all() as Array<{ id: string }>).map(
        (row) => row.id,
      ),
    )
    const docSessions = engine.db.prepare("SELECT DISTINCT session_id FROM docs").all() as Array<{
      session_id: string
    }>
    const orphans = docSessions.filter((row) => !live.has(row.session_id)).length
    check("orphan-docs", orphans === 0, `${orphans} orphan`, warns)
  } catch (error) {
    check("orphan-docs", false, String(error), warns)
  }
  try {
    const mismatch = num(
      (engine.db
        .prepare(
          `SELECT COUNT(*) AS c FROM sess_docs sd
           WHERE sd.n != (SELECT COUNT(*) FROM docs d WHERE d.session_id = sd.session_id)
              OR sd.docs != (SELECT COUNT(*) FROM docs d WHERE d.session_id = sd.session_id AND d.chunk_idx = 0)`,
        )
        .get() as { c: number } | undefined)?.c,
    )
    check("doc-counts", mismatch === 0, `${mismatch} session(s) mismatch`, warns)
  } catch (error) {
    check("doc-counts", false, String(error), warns)
  }

  try {
    const kinds = engine.db
      .prepare("SELECT kind, COUNT(*) AS n FROM docs GROUP BY kind ORDER BY n DESC")
      .all() as Array<{ kind: string; n: number }>
    console.log(`index-kinds: ${kinds.map((row) => `${row.kind}=${row.n}`).join(" ") || "-"}`)
    const chunks = num(
      (engine.db.prepare("SELECT COUNT(*) AS c FROM docs WHERE chunk_idx > 0").get() as { c: number } | undefined)?.c,
    )
    const longest = num(
      (engine.db.prepare("SELECT MAX(LENGTH(text)) AS m FROM docs").get() as { m: number } | undefined)?.m,
    )
    console.log(`index-shape: chunks=${chunks} longest=${longest} chars`)
  } catch (error) {
    check("index-shape", false, String(error), warns)
  }
  try {
    const rows = engine.db
      .prepare(
        "SELECT k, v FROM meta WHERE k IN ('wm_msg','wm_part_rowid','sess_seeded','schema','src_path') ORDER BY k",
      )
      .all() as Array<{ k: string; v: string }>
    console.log(`meta: ${rows.map((row) => `${row.k}=${String(row.v).slice(0, 48)}`).join(" ") || "-"}`)
  } catch (error) {
    check("meta", false, String(error), warns)
  }

  try {
    engine.db.run("INSERT INTO msgfts(msgfts) VALUES('integrity-check')")
    engine.db.run("INSERT INTO msgfts_cjk(msgfts_cjk) VALUES('integrity-check')")
    check("fts-integrity", true, "ok", warns, true)
  } catch (error) {
    check("fts-integrity", false, String(error), warns, true)
  }
  try {
    const row = engine.db.prepare("PRAGMA quick_check").get() as Record<string, string> | null
    const result = row ? Object.values(row)[0] : "no result"
    check("quick-check", result === "ok", result ?? "?", warns, true)
  } catch (error) {
    check("quick-check", false, String(error), warns, true)
  }

  const events = readEvents()
  const lastSync = [...events].reverse().find((event) => event.event === "sync")
  if (lastSync) {
    console.log(
      `last-sync: ${lastSync.ts} ms=${lastSync.ms} docs+=${lastSync.docsWritten ?? 0} backlog=${lastSync.backlog ?? 0} busy=${Boolean(
        lastSync.busy,
      )}`,
    )
  } else {
    console.log("last-sync: (no sync event yet)")
  }
  console.log(`result: ${warns.count} warning(s), ${warns.fatal} fatal`)
  if (warns.fatal) process.exitCode = 1
}

function showWatch(intervalSeconds: number, once: boolean): void {
  const engine = openEngine()
  const loop = () => {
    const info = engineInfo(engine)
    const events = readRecentEvents()
    const last = [...events]
      .reverse()
      .find((event) => ["search", "tool_search", "sync", "error"].includes(String(event.event)))
    const lastText = last
      ? `${last.event}${last.totalMs ?? last.ms ? ` ${fmt(num(last.totalMs ?? last.ms))}ms` : ""}${
          last.hits !== undefined ? ` hits=${last.hits}` : ""
        }`
      : "-"
    console.log(
      `${new Date().toISOString()} docs=${info.docs} sessions=${info.sessions} pending=${info.pending} backlog=${
        info.backlog
      } wal=${fmt(info.walBytes / 1_048_576, 2)}MB last=${lastText}`,
    )
  }
  if (once) {
    loop()
    return
  }
  console.log(`watching every ${intervalSeconds}s (Ctrl-C to stop)`)
  for (;;) {
    loop()
    Bun.sleepSync(intervalSeconds * 1000)
  }
}

if (command === "logs") {
  console.log(readLogTail(Number(process.argv[3]) || 50).join("\n"))
  process.exit(0)
}

if (command === "stats") {
  showStats(Number(process.argv[3]) || 0)
  logEvent("cli", { command, ms: +(performance.now() - startedAt).toFixed(0) })
  process.exit(0)
}

if (command === "doctor") {
  showDoctor()
  logEvent("cli", { command, ms: +(performance.now() - startedAt).toFixed(0), warnings: process.exitCode === 1 })
  process.exit()
}

if (command === "watch") {
  const arg = process.argv[3]
  const once = arg === "once"
  showWatch(once ? 2 : Number(arg) || 2, once)
  process.exit(0)
}

const engine = openEngine()
if (engine.error) {
  console.log(`engine error: ${engine.error}`)
  process.exit(1)
}

function printStatus(): void {
  const status = engineStatus(engine)
  console.log(
    status.ok
      ? `indexed ${status.indexedMessages} docs${status.pending ? ` (catching up, backlog ~${status.backlog})` : ""}`
      : `error: ${status.error}`,
  )
}

if (command === "status") {
  printStatus()
} else if (command === "reindex") {
  // Watermarks can only move forward; an index built by an older version that
  // skipped rows needs a full replay, not a catch-up.
  const dropped = num(
    (engine.db.prepare("SELECT COUNT(*) AS c FROM sess_wm").get() as { c: number } | undefined)?.c,
  )
  engine.db.run("DELETE FROM sess_wm")
  engine.db.run("DELETE FROM meta WHERE k IN ('wm_msg','wm_part_rowid','sess_seeded')")
  const started = performance.now()
  const status = buildAll(engine)
  const elapsed = (performance.now() - started).toFixed(0)
  console.log(`reindexed ${status.indexedMessages} docs in ${elapsed}ms (${dropped} session cursor(s) reset)`)
  printStatus()
  logEvent("sync", { source: "cli-reindex", ...syncSnapshot() })
} else if (command === "prune") {
  const { removed } = pruneIndex(engine)
  console.log(`pruned ${removed} stale session(s)`)
  printStatus()
} else if (command === "vacuum") {
  console.log(vacuumIndex(engine) ? "vacuum done" : "vacuum failed")
  printStatus()
} else if (command === "all") {
  const started = performance.now()
  buildAll(engine)
  console.log(`build done in ${(performance.now() - started).toFixed(0)}ms`)
  const { removed } = pruneIndex(engine)
  console.log(`pruned ${removed} stale session(s)`)
  console.log(vacuumIndex(engine) ? "vacuum done" : "vacuum failed")
  printStatus()
  logEvent("sync", { source: "cli", ...syncSnapshot() })
} else {
  const started = performance.now()
  const status = buildAll(engine)
  console.log(`indexed ${status.indexedMessages} docs in ${(performance.now() - started).toFixed(0)}ms`)
  printStatus()
  logEvent("sync", { source: "cli", ...syncSnapshot() })
}
logEvent("cli", { command, ms: +(performance.now() - startedAt).toFixed(0) })
