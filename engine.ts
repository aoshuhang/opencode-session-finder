/**
 * Core search engine for opencode v2 session history (SQLite storage).
 *
 * v2-only: sessions live in `session_v2` (version 2.x), messages in
 * `session_message` (prompt text in $.text, assistant reply text in
 * $.content[] blocks, compaction summaries in $.summary), plus reply text in
 * `session_part` for 2.4+.
 *
 * - FTS5 trigram sidecar index (~/.cache/opencode-session-finder/index.db,
 *   overridable via SESSION_FINDER_CACHE) with external content kept in
 *   `docs`; texts are upserted because assistant messages stream in place.
 * - Ranking blends BM25, hit density (matches / session size), recency and
 *   prompt-vs-reply weighting; hits fold into root sessions so subagent
 *   traffic does not drown the parent conversation.
 * - opencode.db is opened through its own read-only connection; the sidecar
 *   is derived and deletable.
 */

import { Database } from "bun:sqlite"
import { isWideChar } from "./layout.ts"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { statSync, mkdirSync, existsSync, chmodSync } from "node:fs"
import { pathToFileURL } from "node:url"

export type DocKind = "user" | "assistant" | "compaction" | "part" | "title" | "tool"

export type Hit = {
  /** Root session id (subagent hits fold into their parent). */
  sessionId: string
  title: string
  directory: string
  timeUpdated: number
  /** Indexed docs of the whole family that matched. */
  msgCount: number
  promptHits: number
  replyHits: number
  /** How many distinct subagent sessions contributed hits. */
  subSessions: number
  snippet: string
  /** Rank score (higher = better); debug/ordering only. */
  score: number
}

export type Scope = "dir" | "anywhere"

export type EngineStatus = {
  ok: boolean
  error?: string
  indexedMessages: number
  pending: boolean
  /** Source rows not yet ingested (upper-bound estimate). */
  backlog: number
}

export type SearchMetrics = {
  /** Time inside incremental index catch-up. */
  syncMs: number
  /** Time in the matching SQL (FTS/LIKE). */
  queryMs: number
  /** Time folding rows into ranked sessions. */
  groupMs: number
  /** Raw matched docs before folding. */
  rows: number
  /** The `limit` this search was asked for (UI shows "N+" off it). */
  limit?: number
  /** One entry per OR group (`a | b` yields 2); absent means 1. */
  groups?: number
  /** Time reloading the session metadata index. */
  metaMs?: number
  /** Session metadata came from cache (no reload). */
  metaHit?: boolean
  /** Title-only rows appended after the doc query. */
  titleRows?: number
  /** Sessions after subagent folding. */
  folded?: number
  /** The 500-row match cap was hit; results may be partial. */
  capped?: boolean
  /** Which FTS path ran; "mixed" when OR groups used different tables. */
  path?: "both" | "unigram" | "trigram" | "none" | "mixed"
  /** Number of `-term` exclusions applied. */
  excluded?: number
  /** Positive terms (trigram + unigram) across every OR group. */
  terms?: number
  /** Quoted phrases inside the positive terms. */
  phrases?: number
  /** Time filter bounds applied (local ms timestamps). */
  after?: number
  before?: number
}

export type SearchResult = {
  hits: Hit[]
  pending: boolean
  ok: boolean
  metrics: SearchMetrics
  /** Present when the query itself failed (previously swallowed). */
  error?: string
}

/** Per-process snapshot of the last incremental sync, for logs and stats. */
export type SyncSnapshot = {
  at: number
  ms: number
  rounds: number
  messages: number
  parts: number
  sessions: number
  docsWritten: number
  pending: boolean
  backlog: number
  budgetMs: number
  busy: boolean
  seeded: boolean
  partReset: boolean
  slow: boolean
  docInserts: number
  docUpdates: number
  docDeletes: number
  error?: string
}

const emptySyncSnapshot = (): SyncSnapshot => ({
  at: 0,
  ms: 0,
  rounds: 0,
  messages: 0,
  parts: 0,
  sessions: 0,
  docsWritten: 0,
  pending: false,
  backlog: 0,
  budgetMs: 0,
  busy: false,
  seeded: false,
  partReset: false,
  slow: false,
  docInserts: 0,
  docUpdates: 0,
  docDeletes: 0,
})

let lastSync = emptySyncSnapshot()
let partResets = 0
const docCounters = { inserts: 0, updates: 0, deletes: 0 }

export function syncSnapshot(): SyncSnapshot {
  return lastSync
}

// Bumped to 11: docs gained chunk_idx (logical-document tracking for density)
// and sess_docs gained `docs` (logical doc count; `n` stays the chunk count),
// plus tool parts joined the index. The bump forces one transparent rebuild.
export const SCHEMA_VERSION = 11
const DEFAULT_SIDE_DIR = join(homedir(), ".cache", "opencode-session-finder")

/**
 * Incremental sync is bounded by wall-clock, not row count, so a cold index
 * never blocks the TUI for hundreds of milliseconds. The background builder
 * still drains at full speed because buildAll loops syncIndex.
 */
function envInt(name: string, fallback: number): number {
  const value = Number(process.env[name])
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
}
const syncBatch = () => envInt("SESSION_FINDER_SYNC_BATCH", 64)
const syncBudgetMs = () => envInt("SESSION_FINDER_SYNC_MS", 12)
const activeSessionBudget = () => envInt("SESSION_FINDER_ACTIVE_BUDGET", 8)
/** Long docs are split into chunks of this size instead of being truncated. */
const maxDocChars = () => envInt("SESSION_FINDER_DOC_CHARS", 262144)
/**
 * Stop a batch after roughly this many indexed characters. Row counts alone
 * overshoot the wall-clock budget when a page holds huge pasted documents.
 */
const syncCharBudget = () => envInt("SESSION_FINDER_SYNC_CHARS", 131072)
/**
 * Sessions updated within this window are still streaming; defer their
 * per-session replay so a live reply is not rewritten on every keystroke.
 * The global rowid scan still indexes them, so search stays fresh.
 */
const streamGraceMs = () => envInt("SESSION_FINDER_STREAM_GRACE_MS", 800)
/** Tool parts: index name + input + leading output (never the whole output). */
const indexTools = () => process.env.SESSION_FINDER_INDEX_TOOLS !== "0"
/** SQL-side truncation for tool fields (hardwired into the part queries). */
const TOOL_INPUT_CHARS = 320
const TOOL_OUTPUT_CHARS = 240

// Ranking weights: bm25 (normalized) + density + recency + prompt presence.
// Density divides hits by the session's indexed doc count, so a 3-hit
// 20-message session beats a 30-hit 5000-message one.
const WEIGHTS = { bm25: 0.4, density: 0.2, recency: 0.3, prompt: 0.1 }
/** Recency half-life in days. */
const RECENCY_DAYS = 10

export function sidecarPath(): string {
  const dir = process.env.SESSION_FINDER_CACHE || DEFAULT_SIDE_DIR
  return join(dir, "index.db")
}

export function resolveDbPath(explicit?: string): string {
  const candidates: Array<string | undefined> = [
    ...(explicit ? [explicit] : []),
    process.env.OPENCODE_DB,
    join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "opencode", "opencode.db"),
    join(homedir(), ".local", "share", "opencode", "opencode.db"),
    join(homedir(), ".local", "state", "opencode", "opencode.db"),
  ]
  for (const p of candidates) {
    if (p && existsSync(p) && statSync(p).isFile()) return p
  }
  return join(homedir(), ".local", "share", "opencode", "opencode.db")
}

export type Engine = {
  /** Sidecar index (writable). */
  db: Database
  /** opencode.db, opened with a read-only connection (never attached). */
  src: Database
  attachPath: string
  /** opencode's (session_id, time_created, id) index; the fast probes pin it. */
  msgTimeIndex: boolean
  error?: string
}

// Prepared statements are reusable across sync/search calls; rebuilding them
// per row was a measurable share of the cold-build cost. Sync statements are
// a fixed set; search statements vary with the query shape and get their own
// small pool so a burst of shapes never evicts the hot sync statements.
type StmtPool = "sync" | "search" | "src"
const statementCache = new WeakMap<Database, Record<StmtPool, Map<string, any>>>()

function prepared(db: Database, sql: string, pool: StmtPool): any {
  let cache = statementCache.get(db)
  if (!cache) {
    cache = { sync: new Map(), search: new Map(), src: new Map() }
    statementCache.set(db, cache)
  }
  const bucket = cache[pool]
  const cached = bucket.get(sql)
  if (cached) return cached
  if (bucket.size > (pool === "search" ? 64 : 512)) bucket.clear()
  // Clearing drops the references; bun:sqlite finalizes on GC. Calling
  // finalize() here would risk freeing a statement that an outer call is
  // still stepping, and the caches are bounded anyway.
  const created = db.prepare(sql)
  bucket.set(sql, created)
  return created
}

/** Statement on the writable sidecar. */
function stmt(engine: Engine, sql: string, pool: "sync" | "search" = "sync"): any {
  return prepared(engine.db, sql, pool)
}

/** Statement on the read-only source database. */
function srcStmt(engine: Engine, sql: string): any {
  return prepared(engine.src, sql, "src")
}

// Row shapes: the compile-time contract for sqlite selects. bun:sqlite
// generics type .get()/.all() at this boundary; numeric fields still pass
// through num() before arithmetic use.
type MetaRow = { v: string }
type SessionRow = {
  id: string
  title: string | null
  directory: string
  time_updated: number
  parent_id: string | null
}
type MsgRow = {
  id: string
  session_id: string
  type: string
  time_created: number
  time_updated: number
  data: string
}
type PartRow = {
  message_id: string
  ordinal: number
  session_id: string
  time_updated: number
  /** `text` or `tool` (the only part types we index). */
  part_type?: string
  text: string | null
  tool_name?: string | null
  tool_input?: string | null
  tool_output?: string | null
  tool_error?: string | null
  /** 1/0 from ingestPartBatch; undefined on the per-session path (always v2). */
  is_v2?: number
}
type DocRow = { id: number; text: string; kind: string; cjk_text: string; chunk_idx: number }
type MatchRow = {
  session_id: string
  doc_key: string
  text: string
  kind: string
  score: number
}
type StaleSession = { session_id: string }
type FtsDeleteRow = DocRow & { session_id: string; doc_key: string }

const engineCache = { key: "", engine: null as Engine | null }

/** Test seam: forget the cached engine (env/sidecar switches between cases). */
export function resetEngineCache(): void {
  engineCache.key = ""
  engineCache.engine = null
  lastBacklogAt = 0
  lastBacklogValue = 0
  lastPruneAt = 0
}

function privateDir(dir: string): void {
  mkdirSync(dir, { recursive: true })
  try {
    chmodSync(dir, 0o700)
  } catch {
    /* chmod is best-effort (Windows, read-only mounts) */
  }
}

/** Full conversation text lives in the sidecar: never leave it group-readable. */
function privateFile(file: string): void {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      chmodSync(file + suffix, 0o600)
    } catch {
      /* file may not exist yet */
    }
  }
}

export function openEngine(explicitDb?: string, log?: (m: string) => void): Engine {
  const p = resolveDbPath(explicitDb)
  const side = sidecarPath()
  const key = `${p}|${side}`
  if (engineCache.engine && engineCache.key === key && !engineCache.engine.error) return engineCache.engine

  const engine: Engine = { db: null as unknown as Database, src: null as unknown as Database, attachPath: p, msgTimeIndex: false }
  try {
    privateDir(dirname(side))
    engine.db = new Database(side)
    privateFile(side)
    engine.db.run("PRAGMA journal_mode = WAL")
    // Long waits freeze the TUI. 250ms is comfortably above one bounded sync
    // transaction; a writer that still holds the lock is retried as pending.
    engine.db.run("PRAGMA busy_timeout = 250")
    engine.db.run("PRAGMA synchronous = NORMAL")
    // WAL/SHM are created by the pragmas above, after the first chmod pass.
    privateFile(side)
    engine.db.run("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)")
    // SQLite's URI filenames (`file:...?mode=ro`) are not enabled in every
    // Bun build: on Linux `ATTACH` of a URI fails with "unable to open
    // database". Open the source through its own read-only connection instead,
    // so the write barrier is enforced by the storage engine on every platform.
    engine.src = new Database(p, { readonly: true })
    engine.src.run("PRAGMA busy_timeout = 250")
    // Probe the v2 schema; an old db degrades instead of throwing later.
    engine.src.prepare("SELECT id, title, directory, time_updated, time_archived FROM session_v2 LIMIT 1").get()
    engine.src
      .prepare("SELECT id, session_id, type, time_created, time_updated, data FROM session_message LIMIT 1")
      .get()
    // Pinning this index keeps syncBacklog's COUNT on an index scan instead
    // of the 376ms bloom-filter plan. Synthetic/older databases may not have
    // it, so the SQL is only pinned when it exists.
    engine.msgTimeIndex = !!engine.src
      .prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'index' AND name = ?")
      .get("session_message_session_time_created_id_idx")

    // TUI, server and the background builder may open the sidecar at the same
    // time. Keep version check + DROP/CREATE/meta in one transaction so a
    // concurrent rebuild cannot interleave or run twice off a stale read.
    const setup = engine.db.transaction(() => {
      const metaVer = Number((engine.db.prepare("SELECT v FROM meta WHERE k='schema'").get() as MetaRow | undefined)?.v || 0)
      const metaPath = (engine.db.prepare("SELECT v FROM meta WHERE k='src_path'").get() as MetaRow | undefined)?.v
      const rebuild = metaVer !== SCHEMA_VERSION || metaPath !== p
      if (rebuild) log?.(`(re)building index for ${p}`)
      if (rebuild) {
        // Column layouts change between schema versions; CREATE IF NOT EXISTS
        // would keep a stale table, so drop everything and recreate below.
        engine.db.exec(
          "DROP TABLE IF EXISTS msgfts; DROP TABLE IF EXISTS msgfts_cjk; DROP TABLE IF EXISTS docs; DROP TABLE IF EXISTS sess_docs; DROP TABLE IF EXISTS sess_wm; DELETE FROM meta;",
        )
      }
      engine.db.exec(`
        CREATE TABLE IF NOT EXISTS docs (
          id INTEGER PRIMARY KEY,
          doc_key TEXT NOT NULL UNIQUE,
          session_id TEXT NOT NULL,
          kind TEXT NOT NULL DEFAULT 'assistant',
          text TEXT NOT NULL,
          cjk_text TEXT NOT NULL DEFAULT '',
          chunk_idx INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS docs_session_idx ON docs (session_id);
        CREATE INDEX IF NOT EXISTS docs_session_kind_idx ON docs (session_id, kind);
        CREATE TABLE IF NOT EXISTS sess_docs (
          session_id TEXT PRIMARY KEY,
          n INTEGER NOT NULL,
          docs INTEGER NOT NULL DEFAULT 0
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS sess_wm (
          session_id TEXT PRIMARY KEY,
          time_updated INTEGER NOT NULL,
          stage TEXT NOT NULL DEFAULT 'msg',
          msg_t INTEGER NOT NULL DEFAULT 0,
          msg_id TEXT NOT NULL DEFAULT '',
          part_t INTEGER NOT NULL DEFAULT 0,
          part_mid TEXT NOT NULL DEFAULT '',
          part_ord INTEGER NOT NULL DEFAULT -1
        ) WITHOUT ROWID;
      `)
      if (rebuild) {
        engine.db.run("INSERT OR REPLACE INTO meta(k, v) VALUES ('schema', ?)", [String(SCHEMA_VERSION)])
        engine.db.run("INSERT OR REPLACE INTO meta(k, v) VALUES ('src_path', ?)", [p])
      }
      // External-content FTS: text stored once in docs; the virtual table keeps
      // only the trigram index and reads rows back from docs on query.
      engine.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS msgfts USING fts5(
          text,
          session_id UNINDEXED,
          doc_key UNINDEXED,
          content = 'docs',
          content_rowid = 'id',
          tokenize = 'trigram'
        );
      `)
      // Second FTS for one/two-character terms (trigram cannot match them):
      // cjk_text is the same content with CJK chars spaced apart, so unicode61
      // treats every CJK character as a token and a word-sized phrase — "退 款"
      // — matches any occurrence. ASCII stays tokenized as whole words, so
      // short ASCII terms match as word prefixes ("ab*").
      engine.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS msgfts_cjk USING fts5(
          cjk_text,
          session_id UNINDEXED,
          doc_key UNINDEXED,
          content = 'docs',
          content_rowid = 'id',
          tokenize = 'unicode61'
        );
      `)
    })
    setup.immediate()
  } catch (e) {
    engine.error = String(e instanceof Error ? e.message : e)
    // Do not keep a half-open handle cached as "errored"; the next open retries
    // from scratch instead of leaking one Database per failed attempt.
    try {
      engine.db?.close()
    } catch {
      /* already unusable */
    }
    try {
      engine.src?.close()
    } catch {
      /* already unusable */
    }
  }
  engineCache.key = key
  engineCache.engine = engine
  return engine
}

// -- extraction --------------------------------------------------------------

function num(v: unknown): number {
  const n = typeof v === "number" ? v : Number(v)
  return Number.isFinite(n) ? n : 0
}

function asText(v: unknown): string {
  return typeof v === "string" ? v : ""
}

function bodyOf(data: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(data)
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/**
 * Searchable text of one session_message row, or "" when the row carries
 * nothing we index. User prompts, assistant text blocks and compaction
 * summaries; reasoning, tool calls and tool output stay out.
 */
export function messageText(type: string, data: string): string {
  const body = bodyOf(data)
  if (!body) return ""
  if (type === "user") return asText(body.text).trim()
  if (type === "compaction") return asText(body.summary).trim()
  if (type === "assistant") {
    const content = body.content
    if (!Array.isArray(content)) return ""
    const parts: string[] = []
    for (const block of content) {
      if (!block || typeof block !== "object") continue
      const item = block as Record<string, unknown>
      if (item.type !== "text") continue
      const text = asText(item.text).trim()
      if (text) parts.push(text)
    }
    return parts.join("\n\n")
  }
  return ""
}

function messageKind(type: string): DocKind {
  if (type === "user") return "user"
  if (type === "compaction") return "compaction"
  return "assistant"
}

/** Only these row types can carry searchable text; everything else is skipped
 * without parsing its (often large) JSON body. */
const INDEXABLE_MESSAGE_TYPES = new Set(["user", "assistant", "compaction"])

// -- sync --------------------------------------------------------------------

function getWm(engine: Engine, key: string): string {
  return stmt(engine, "SELECT v FROM meta WHERE k = ?").get(key)?.v || ""
}

function setWm(engine: Engine, key: string, value: string): void {
  stmt(engine, "INSERT OR REPLACE INTO meta(k, v) VALUES (?, ?)").run(key, value)
}

/** Split a long doc on paragraph boundaries instead of truncating it. */
function chunkText(text: string, max: number): string[] {
  if (text.length <= max) return [text]
  const chunks: string[] = []
  let rest = text
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n\n", max)
    if (cut < Math.floor(max / 2)) cut = rest.lastIndexOf("\n", max)
    if (cut < Math.floor(max / 2)) cut = max
    chunks.push(rest.slice(0, cut))
    // Keep the separator in the next chunk: dropping it made the indexed text
    // differ from the message body at every chunk boundary.
    rest = rest.slice(cut)
  }
  if (rest) chunks.push(rest)
  return chunks
}

function docKeyOf(base: string, index: number): string {
  return index === 0 ? base : `${base}#${index}`
}

type StoredDoc = DocRow & { doc_key: string; session_id: string }

function removeDoc(engine: Engine, row: FtsDeleteRow): void {
  docCounters.deletes++
  stmt(engine, "INSERT INTO msgfts(msgfts, rowid, text, session_id, doc_key) VALUES ('delete', ?, ?, ?, ?)").run(
    row.id,
    row.text,
    row.session_id,
    row.doc_key,
  )
  stmt(engine, "INSERT INTO msgfts_cjk(msgfts_cjk, rowid, cjk_text, session_id, doc_key) VALUES ('delete', ?, ?, ?, ?)").run(
    row.id,
    row.cjk_text,
    row.session_id,
    row.doc_key,
  )
  stmt(engine, "DELETE FROM docs WHERE id = ?").run(row.id)
  // n counts chunks; docs counts logical documents (chunk 0 only). Density
  // divides by logical docs so a 4-chunk paste does not inflate the signal.
  stmt(
    engine,
    "UPDATE sess_docs SET n = n - 1, docs = MAX(0, docs - ?) WHERE session_id = ? AND n > 0",
  ).run(row.chunk_idx === 0 ? 1 : 0, row.session_id)
}

/** Drop every chunk of one logical document (content no longer exists). */
function removeDocKey(engine: Engine, docKey: string): void {
  const existing = stmt(
    engine,
    "SELECT id, doc_key, session_id, text, kind, cjk_text, chunk_idx FROM docs WHERE doc_key = ? OR (doc_key >= ? AND doc_key < ?)",
  ).all(docKey, docKey + "#", docKey + "$") as StoredDoc[]
  for (const row of existing) removeDoc(engine, row)
}

/** Insert, replace or delete every chunk of one logical document. */
function replaceDoc(engine: Engine, docKey: string, sessionId: string, kind: DocKind, text: string): void {
  const chunks = text ? chunkText(text, maxDocChars()) : []
  const wanted = chunks.map((chunk, index) => ({ key: docKeyOf(docKey, index), text: chunk, index }))
  const keep = new Set(wanted.map((chunk) => chunk.key))
  // Range over the UNIQUE(doc_key) index: `base` plus `base#<n>` chunks, where
  // `$` (0x24) is the next code unit after `#` (0x23) so the range is exact.
  // A LIKE 'base#%' predicate degrades to a full docs scan (0.38ms/call,
  // 750ms per cold build at 3k docs); the range form stays on the index.
  const existing = stmt(
    engine,
    "SELECT id, doc_key, session_id, text, kind, cjk_text, chunk_idx FROM docs WHERE doc_key = ? OR (doc_key >= ? AND doc_key < ?)",
  ).all(docKey, docKey + "#", docKey + "$") as StoredDoc[]
  const byKey = new Map(existing.map((row) => [row.doc_key, row]))
  for (const row of existing) if (!keep.has(row.doc_key)) removeDoc(engine, row)

  for (const chunk of wanted) {
    const old = byKey.get(chunk.key)
    // cjk_text is derived from text, so an unchanged row needs no recompute.
    if (old && old.text === chunk.text && old.kind === kind) continue
    const cjk = spacedCjk(chunk.text)
    if (!old) {
      docCounters.inserts++
      const inserted = stmt(
        engine,
        "INSERT INTO docs(doc_key, session_id, kind, text, cjk_text, chunk_idx) VALUES (?, ?, ?, ?, ?, ?)",
      ).run(chunk.key, sessionId, kind, chunk.text, cjk, chunk.index)
      const id = num(inserted.lastInsertRowid)
      stmt(engine, "INSERT INTO msgfts(rowid, text, session_id, doc_key) VALUES (?, ?, ?, ?)").run(
        id,
        chunk.text,
        sessionId,
        chunk.key,
      )
      stmt(engine, "INSERT INTO msgfts_cjk(rowid, cjk_text, session_id, doc_key) VALUES (?, ?, ?, ?)").run(
        id,
        cjk,
        sessionId,
        chunk.key,
      )
      stmt(
        engine,
        "INSERT INTO sess_docs(session_id, n, docs) VALUES (?, 1, ?) ON CONFLICT(session_id) DO UPDATE SET n = n + 1, docs = docs + excluded.docs",
      ).run(sessionId, chunk.index === 0 ? 1 : 0)
      continue
    }
    docCounters.updates++
    stmt(engine, "INSERT INTO msgfts(msgfts, rowid, text, session_id, doc_key) VALUES ('delete', ?, ?, ?, ?)").run(
      old.id,
      old.text,
      sessionId,
      old.doc_key,
    )
    stmt(engine, "INSERT INTO msgfts_cjk(msgfts_cjk, rowid, cjk_text, session_id, doc_key) VALUES ('delete', ?, ?, ?, ?)").run(
      old.id,
      old.cjk_text,
      sessionId,
      old.doc_key,
    )
    stmt(engine, "UPDATE docs SET text = ?, cjk_text = ?, kind = ? WHERE id = ?").run(
      chunk.text,
      cjk,
      kind,
      old.id,
    )
    stmt(engine, "INSERT INTO msgfts(rowid, text, session_id, doc_key) VALUES (?, ?, ?, ?)").run(
      old.id,
      chunk.text,
      sessionId,
      old.doc_key,
    )
    stmt(engine, "INSERT INTO msgfts_cjk(rowid, cjk_text, session_id, doc_key) VALUES (?, ?, ?, ?)").run(
      old.id,
      cjk,
      sessionId,
      old.doc_key,
    )
  }
}

/** Searchable text of one part row: reply text, or the bounded tool digest. */
function partText(row: PartRow): string {
  if (row.part_type === "tool") {
    // Only name + input + leading output/error are indexed. Full tool output
    // is the bulk of a session database (read alone can be tens of MB) and
    // would multiply the sidecar size for little recall.
    const parts: string[] = []
    if (row.tool_name) parts.push(`tool ${row.tool_name}`)
    if (row.tool_input) parts.push(row.tool_input)
    if (row.tool_output) parts.push(row.tool_output)
    if (row.tool_error) parts.push(`error ${row.tool_error}`)
    return parts.join("\n").trim()
  }
  return (row.text || "").trim()
}

/** Ingest rows until the deadline or character budget; returns consumed. */
function ingestMessages(engine: Engine, rows: MsgRow[], deadline = Infinity, charBudget = Infinity): number {
  let processed = 0
  let chars = 0
  for (const row of rows) {
    // Stop before starting another doc once the budget is spent; one doc can
    // still overshoot (a single huge paste is not interruptible mid-chunk).
    if (processed > 0 && (performance.now() > deadline || chars >= charBudget)) break
    // Advance the watermark over non-indexable rows without parsing them.
    if (!INDEXABLE_MESSAGE_TYPES.has(row.type)) {
      processed++
      continue
    }
    const text = messageText(row.type, row.data)
    chars += text.length
    // An edited message can lose its text; drop the stale doc instead of
    // leaving the old content searchable forever.
    if (!text) removeDocKey(engine, `msg:${row.id}`)
    else replaceDoc(engine, `msg:${row.id}`, row.session_id, messageKind(row.type), text)
    processed++
  }
  return processed
}

/** Ingest part rows until the deadline or character budget; returns consumed. */
function ingestParts(engine: Engine, rows: PartRow[], deadline = Infinity, charBudget = Infinity): number {
  let processed = 0
  let chars = 0
  for (const row of rows) {
    if (processed > 0 && (performance.now() > deadline || chars >= charBudget)) break
    // The global rowid scan also sees non-v2 parts; advance past them so the
    // watermark never parks behind v1 history. (Undefined = per-session path,
    // which only ever selects v2 sessions.)
    if (row.is_v2 === 0) {
      processed++
      continue
    }
    const text = partText(row)
    chars += text.length
    const key = `part:${row.message_id}:${row.ordinal}`
    if (!text) removeDocKey(engine, key)
    else replaceDoc(engine, key, row.session_id, row.part_type === "tool" ? "tool" : "part", text)
    processed++
  }
  return processed
}

const BUSY_RE = /busy|locked/i

// -- incremental sync (0.5.3: cursor pagination + cheap probes) --------------

type MsgWatermark = { t: number; id: string }

function readMsgWatermark(engine: Engine): MsgWatermark {
  const raw = getWm(engine, "wm_msg")
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as unknown
      if (Array.isArray(parsed) && parsed.length === 2) {
        return { t: num(parsed[0]), id: String(parsed[1] ?? "") }
      }
    } catch {
      /* fall back to the legacy time-only watermark */
    }
  }
  return { t: Number(getWm(engine, "wm_created") || 0), id: "" }
}

function writeMsgWatermark(engine: Engine, row: MsgRow): void {
  setWm(engine, "wm_msg", JSON.stringify([num(row.time_created), row.id]))
}

const V2_IDS = "SELECT id FROM session_v2 WHERE version LIKE '2.%'"

function msgFilter(): string {
  return `(time_created > ? OR (time_created = ? AND id > ?))
          AND session_id IN (${V2_IDS})`
}

/**
 * Cheap "any new v2 message?" probe. MAX(time_created) is a covering-index
 * lookup (0.001ms). The strict check uses a row-value comparison so the
 * planner walks the time index only over rows newer than the watermark; the
 * old join form scanned the whole (session_id, time_created, id) covering
 * index (~1.9ms) when the only newer rows belonged to non-v2 sessions.
 */
function hasMsgWork(engine: Engine): boolean {
  const wm = readMsgWatermark(engine)
  const max = num(srcStmt(engine, "SELECT MAX(time_created) AS m FROM session_message").get()?.m)
  if (max < wm.t) return false
  return !!srcStmt(
    engine,
    `SELECT 1 AS x FROM session_message m
     WHERE (m.time_created, m.id) > (?, ?)
       AND EXISTS (SELECT 1 FROM session_v2 v WHERE v.id = m.session_id AND v.version LIKE '2.%')
     LIMIT 1`,
  ).get(wm.t, wm.id)
}

type BatchResult = { more: boolean; rows: number }

/**
 * Ingest one bounded message page. `more` needs no extra probe: a short page
 * means the LIMIT was not reached, so nothing else matches the filter.
 */
function ingestMsgBatch(engine: Engine, deadline: number, charBudget: number): BatchResult {
  const wm = readMsgWatermark(engine)
  const limit = syncBatch()
  const rows = srcStmt(
    engine,
    `SELECT id, session_id, type, time_created, time_updated, data
     FROM session_message
     WHERE ${msgFilter()}
     ORDER BY time_created, id
     LIMIT ?`,
  ).all(wm.t, wm.t, wm.id, limit) as MsgRow[]
  const processed = ingestMessages(engine, rows, deadline, charBudget)
  if (processed) writeMsgWatermark(engine, rows[processed - 1])
  return { more: processed < rows.length || rows.length >= limit, rows: processed }
}

function readPartWatermark(engine: Engine): number {
  const wm = Number(getWm(engine, "wm_part_rowid") || 0)
  const max = num(srcStmt(engine, "SELECT MAX(rowid) AS m FROM session_part").get()?.m)
  if (max < wm) {
    // VACUUM may renumber rowids; replay from the start (upserts are idempotent).
    partResets++
    setWm(engine, "wm_part_rowid", "0")
    return 0
  }
  return wm
}

/** Part types the index consumes; tool output is opt-out (SESSION_FINDER_INDEX_TOOLS=0). */
function partTypesSql(): string {
  return indexTools() ? "'text','tool'" : "'text'"
}

function hasPartWork(engine: Engine): boolean {
  // Fast rowid probe. ingestPartBatch() now consumes non-v2 text parts too
  // (skipping them in ingestParts) and advances the watermark past them, so a
  // v1 part can no longer keep this probe true forever and block seeding.
  return !!srcStmt(
    engine,
    `SELECT 1 AS x FROM session_part WHERE rowid > ? AND type IN (${partTypesSql()}) LIMIT 1`,
  ).get(readPartWatermark(engine))
}

/** Tool-field projection shared by the global and per-session part scans. */
const PART_COLUMNS = `p.message_id AS message_id, p.ordinal AS ordinal,
       p.session_id AS session_id, p.time_updated AS time_updated, p.type AS part_type,
       CASE WHEN json_valid(p.data) THEN json_extract(p.data, '$.text') END AS text,
       CASE WHEN json_valid(p.data) THEN json_extract(p.data, '$.name') END AS tool_name,
       CASE
         WHEN NOT json_valid(p.data) THEN NULL
         WHEN json_type(p.data, '$.state.input') = 'object'
           THEN substr(json_remove(json_extract(p.data, '$.state.input'),
                       '$.oldString', '$.newString', '$.content', '$.edits'), 1, ${TOOL_INPUT_CHARS})
         ELSE substr(json_extract(p.data, '$.state.input'), 1, ${TOOL_INPUT_CHARS})
       END AS tool_input,
       CASE WHEN json_valid(p.data) AND json_extract(p.data, '$.name') <> 'read'
         THEN substr(json_extract(p.data, '$.state.content[0].text'), 1, ${TOOL_OUTPUT_CHARS}) END AS tool_output,
       CASE WHEN json_valid(p.data)
             AND json_extract(p.data, '$.name') NOT IN ('read', 'edit', 'write', 'multiedit')
         THEN substr(json_extract(p.data, '$.state.error'), 1, ${TOOL_OUTPUT_CHARS}) END AS tool_error`

function ingestPartBatch(engine: Engine, deadline: number, charBudget: number): BatchResult {
  const wm = readPartWatermark(engine)
  const limit = syncBatch()
  const rows = srcStmt(
    engine,
    `SELECT p.rowid AS rowid, ${PART_COLUMNS},
            EXISTS (SELECT 1 FROM session_v2 v WHERE v.id = p.session_id AND v.version LIKE '2.%') AS is_v2
     FROM session_part p
     WHERE p.rowid > ? AND p.type IN (${partTypesSql()})
     ORDER BY p.rowid
     LIMIT ?`,
  ).all(wm, limit) as Array<PartRow & { rowid: number }>
  const processed = ingestParts(engine, rows, deadline, charBudget)
  if (processed) setWm(engine, "wm_part_rowid", String(rows[processed - 1].rowid))
  return { more: processed < rows.length || rows.length >= limit, rows: processed }
}

type SessionCursor = {
  id: string
  time_updated: number
  /** sess_wm.time_updated before this pass; paging must not advance it. */
  prev: number
  stage: string
  msg_t: number
  msg_id: string
  part_t: number
  part_mid: string
  part_ord: number
}

type LiveSession = { id: string; time_updated: number }

/** Indexed watermark and cursors; `prev` is separate from the session time. */
type CursorState = {
  id: string
  prev: number
  stage: string
  msg_t: number
  msg_id: string
  part_t: number
  part_mid: string
  part_ord: number
}

/** v2 sessions (id + update time) from the read-only source connection. */
function liveSessions(engine: Engine): LiveSession[] {
  return srcStmt(engine, "SELECT id, time_updated FROM session_v2 WHERE version LIKE '2.%'").all() as LiveSession[]
}

/** Per-session cursors from the sidecar, keyed by session id. */
function sessionCursors(engine: Engine): Map<string, CursorState> {
  const rows = stmt(
    engine,
    `SELECT session_id AS id, time_updated AS prev, stage, msg_t, msg_id, part_t, part_mid, part_ord
     FROM sess_wm`,
  ).all() as CursorState[]
  return new Map(rows.map((row) => [row.id, row]))
}

/**
 * A session needs work when it changed since its watermark, or when a message
 * edit is still above msg_t (the seed/drain race). Streaming sessions wait for
 * the grace window; a seeded-but-undrained cursor (prev 0) and future
 * timestamps (clock skew, imports) are handled immediately.
 */
function sessionNeedsWork(session: LiveSession, state: CursorState | undefined, now: number): boolean {
  const prev = state?.prev ?? 0
  const due =
    session.time_updated > prev || (state?.stage === "msg" && state.msg_t < session.time_updated)
  if (!due) return false
  return prev === 0 || session.time_updated <= now - streamGraceMs() || session.time_updated > now
}

function hasSessionWork(engine: Engine): boolean {
  if (!getWm(engine, "sess_seeded")) return false
  const now = Date.now()
  const cursors = sessionCursors(engine)
  for (const session of liveSessions(engine)) {
    if (sessionNeedsWork(session, cursors.get(session.id), now)) return true
  }
  return false
}

function saveCursor(engine: Engine, cursor: SessionCursor): void {
  stmt(
    engine,
    `INSERT OR REPLACE INTO sess_wm(
       session_id, time_updated, stage, msg_t, msg_id, part_t, part_mid, part_ord
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    cursor.id,
    // Only a drained session may advance time_updated; while pages remain it
    // must stay behind, or hasSessionWork would treat the rest as indexed.
    cursor.prev,
    cursor.stage,
    cursor.msg_t,
    cursor.msg_id,
    cursor.part_t,
    cursor.part_mid,
    cursor.part_ord,
  )
}

/**
 * Re-index messages/parts updated since each session's watermark, one page at
 * a time. A single session with thousands of rows used to be re-read in one
 * go (552ms measured on a 4000-message session, 45x the 12ms budget); the
 * cursors in sess_wm make each call cost at most one page.
 */
function ingestChangedBatch(engine: Engine, deadline: number, charBudget: number): BatchResult & { sessions: number } {
  if (!getWm(engine, "sess_seeded")) return { more: false, rows: 0, sessions: 0 }
  const limit = syncBatch()
  const now = Date.now()
  // The cursor lives in the sidecar and the session in the source database;
  // join them in JS so neither connection needs a cross-database ATTACH.
  const cursors = sessionCursors(engine)
  const changed = liveSessions(engine)
    .map((session) => {
      const state = cursors.get(session.id)
      const cursor: SessionCursor = {
        id: session.id,
        // saveCursor() advances the watermark to this value once drained.
        time_updated: session.time_updated,
        prev: state?.prev ?? 0,
        stage: state?.stage ?? "msg",
        msg_t: state?.msg_t ?? 0,
        msg_id: state?.msg_id ?? "",
        part_t: state?.part_t ?? 0,
        part_mid: state?.part_mid ?? "",
        part_ord: state?.part_ord ?? -1,
      }
      return { session, state, cursor }
    })
    .filter(({ session, state }) => sessionNeedsWork(session, state, now))
    .sort((a, b) => a.session.time_updated - b.session.time_updated)
    .slice(0, activeSessionBudget())
    .map(({ cursor }) => cursor)
  let rows = 0
  let more = changed.length >= activeSessionBudget()
  for (const cursor of changed) {
    if (performance.now() >= deadline) return { more: true, rows, sessions: changed.length }
    if (cursor.stage === "part") {
      const parts = srcStmt(
        engine,
        `SELECT ${PART_COLUMNS}
         FROM session_part p
         WHERE p.session_id = ? AND p.type IN (${partTypesSql()})
           AND (p.time_updated > ? OR (p.time_updated = ?
                AND (p.message_id > ? OR (p.message_id = ? AND p.ordinal > ?))))
         ORDER BY p.time_updated, p.message_id, p.ordinal
         LIMIT ?`,
      ).all(
        cursor.id,
        cursor.part_t,
        cursor.part_t,
        cursor.part_mid,
        cursor.part_mid,
        cursor.part_ord,
        limit,
      ) as PartRow[]
      const processed = ingestParts(engine, parts, deadline, charBudget)
      rows += processed
      if (processed < parts.length || parts.length >= limit) {
        const last = parts[processed - 1]
        if (last) saveCursor(engine, { ...cursor, part_t: num(last.time_updated), part_mid: last.message_id, part_ord: last.ordinal })
        more = true
        continue
      }
      // Session drained: advance to its current time_updated. Cursors restart
      // from there (not from 0), so the next change only scans the delta; the
      // empty tie-break id re-checks rows stamped at exactly that millisecond.
      // msg_t/msg_id are deliberately left untouched: if a message was edited
      // in place between seeding and this drain, overwriting msg_t with the
      // session's current time would skip that edit forever.
      saveCursor(engine, {
        ...cursor,
        prev: cursor.time_updated,
        stage: "msg",
        part_t: cursor.time_updated,
        part_mid: "",
        part_ord: -1,
      })
      continue
    }
    const messages = srcStmt(
      engine,
      `SELECT id, session_id, type, time_created, time_updated, data
       FROM session_message
       WHERE session_id = ? AND (time_updated > ? OR (time_updated = ? AND id > ?))
       ORDER BY time_updated, id
       LIMIT ?`,
    ).all(cursor.id, cursor.msg_t, cursor.msg_t, cursor.msg_id, limit) as MsgRow[]
    const processed = ingestMessages(engine, messages, deadline, charBudget)
    rows += processed
    if (processed < messages.length || messages.length >= limit) {
      const last = messages[processed - 1]
      if (last) saveCursor(engine, { ...cursor, msg_t: num(last.time_updated), msg_id: last.id })
      more = true
      continue
    }
    // Messages drained; switch this session to its part stage on the next call.
    saveCursor(engine, { ...cursor, stage: "part", msg_t: cursor.time_updated, msg_id: "" })
    more = true
  }
  return { more, rows, sessions: changed.length }
}

function seedSessions(engine: Engine): boolean {
  if (getWm(engine, "sess_seeded")) return false
  if (hasMsgWork(engine) || hasPartWork(engine)) return false
  // Message cursors start at each session's current time_updated so later
  // edits scan only the delta. Parts restart from zero and time_updated stays
  // 0, so every session is picked up once more by the changed-session pass:
  // a part updated in place between the global rowid scan and this seed would
  // otherwise sit at or below the seed timestamp and never be re-read (its
  // rowid did not change, so the global scan will not revisit it either).
  // A message edited in that same window stays above msg_t, and
  // hasSessionWork() keeps the session eligible after the part drain while
  // stage='msg' and msg_t < time_updated, so the delta is replayed too.
  const insert = stmt(
    engine,
    `INSERT OR REPLACE INTO sess_wm(session_id, time_updated, stage, msg_t, msg_id, part_t, part_mid, part_ord)
     VALUES (?, 0, 'part', ?, '', 0, '', -1)`,
  )
  for (const session of liveSessions(engine)) insert.run(session.id, session.time_updated)
  setWm(engine, "sess_seeded", "1")
  return true
}

function hasWork(engine: Engine): boolean {
  return !getWm(engine, "sess_seeded") || hasMsgWork(engine) || hasPartWork(engine) || hasSessionWork(engine)
}

const slowSyncMs = () => envInt("SESSION_FINDER_SLOW_MS", 50)
/** Exact backlog is a 9ms join; the sync snapshot only needs it once a second. */
let lastBacklogAt = 0
let lastBacklogValue = 0
/** Opportunistic prune throttle (see maybePruneIndex). */
const PRUNE_INTERVAL_MS = 6 * 3_600_000
let lastPruneAt = 0

/**
 * Bring the index up to date, inline. Wall-clock bounded: a cold index is
 * drained by the background builder instead of freezing the TUI. Returns
 * true when work remains. Records a snapshot for logs/stats.
 */
export function syncIndex(engine: Engine): boolean {
  if (engine.error || !engine.db) return false
  const started = performance.now()
  const budget = syncBudgetMs()
  const resetsBefore = partResets
  try {
    if (!hasWork(engine)) return false
    const docsBefore = num(stmt(engine, "SELECT COUNT(*) AS c FROM docs").get()?.c)
    const countersBefore = { ...docCounters }
    const deadline = started + budget
    const charBudget = syncCharBudget()
    let messages = 0
    let parts = 0
    let sessions = 0
    let rounds = 0
    let seeded = false
    const tx = engine.db.transaction(() => {
      for (let i = 0; i < 8; i++) {
        rounds++
        const messageBatch = ingestMsgBatch(engine, deadline, charBudget)
        const partBatch = ingestPartBatch(engine, deadline, charBudget)
        const changedBatch = ingestChangedBatch(engine, deadline, charBudget)
        messages += messageBatch.rows
        parts += partBatch.rows
        sessions += changedBatch.sessions
        if (seedSessions(engine)) seeded = true
        if (!messageBatch.more && !partBatch.more && !changedBatch.more) break
        if (performance.now() >= deadline) break
      }
    })
    tx.immediate()
    const pending = hasWork(engine)
    const docsAfter = num(stmt(engine, "SELECT COUNT(*) AS c FROM docs").get()?.c)
    const ms = performance.now() - started
    // Counting the backlog costs a join over every pending message (9ms on a
    // 8k-message cold queue). syncIndex runs per search, so keep the number
    // fresh at most once a second; engineStatus still reports it exactly.
    if (pending && hasMsgWork(engine) && Date.now() - lastBacklogAt > 1000) {
      lastBacklogValue = syncBacklog(engine, readMsgWatermark(engine))
      lastBacklogAt = Date.now()
    }
    lastSync = {
      at: Date.now(),
      ms,
      rounds,
      messages,
      parts,
      sessions,
      docsWritten: Math.max(0, docsAfter - docsBefore),
      pending,
      backlog: pending ? lastBacklogValue : 0,
      budgetMs: budget,
      busy: false,
      seeded,
      partReset: partResets > resetsBefore,
      slow: ms > slowSyncMs(),
      docInserts: docCounters.inserts - countersBefore.inserts,
      docUpdates: docCounters.updates - countersBefore.updates,
      docDeletes: docCounters.deletes - countersBefore.deletes,
    }
    return pending
  } catch (e) {
    const message = String(e instanceof Error ? e.message : e)
    const busy = BUSY_RE.test(message)
    if (!busy) engine.error = message
    lastSync = {
      ...emptySyncSnapshot(),
      at: Date.now(),
      ms: performance.now() - started,
      budgetMs: budget,
      busy,
      pending: true,
      slow: performance.now() - started > slowSyncMs(),
      error: message,
    }
    // Busy means another writer temporarily holds the sidecar: report pending
    // work so the UI keeps its retry timer alive and buildAll does not treat
    // the index as drained. A real error has poisoned the engine; stop.
    return busy
  }
}

export function engineStatus(engine: Engine): EngineStatus {
  if (engine.error || !engine.db) {
    return { ok: false, error: engine.error || "engine unavailable", indexedMessages: 0, pending: false, backlog: 0 }
  }
  const c = num(stmt(engine, "SELECT COUNT(*) AS c FROM docs").get()?.c)
  const messages = hasMsgWork(engine)
  const pending = messages || hasPartWork(engine) || hasSessionWork(engine) || !getWm(engine, "sess_seeded")
  const backlog = messages ? syncBacklog(engine, readMsgWatermark(engine)) : 0
  return { ok: true, indexedMessages: c, pending, backlog, error: undefined }
}

/**
 * Count un-ingested messages. The old form re-used msgFilter's `IN (subquery)`
 * and planned as MULTI-INDEX OR + bloom filter: 376ms at a cold watermark on
 * the real database. Pinning the session index brings it to 9ms.
 */
function syncBacklog(engine: Engine, wm: MsgWatermark): number {
  try {
    const pin = engine.msgTimeIndex ? "INDEXED BY session_message_session_time_created_id_idx" : ""
    const row = srcStmt(
      engine,
      `SELECT COUNT(*) AS c FROM (${V2_IDS}) s
       JOIN session_message m ${pin}
         ON m.session_id = s.id AND (m.time_created > ? OR (m.time_created = ? AND m.id > ?))`,
    ).get(wm.t, wm.t, wm.id)
    return num(row?.c)
  } catch {
    return 0
  }
}

export type EngineInfo = {
  ok: boolean
  error?: string
  source: string
  sidecar: string
  schema: number
  docs: number
  sessions: number
  sidecarBytes: number
  walBytes: number
  pending: boolean
  backlog: number
}

/** One-call health/status snapshot used by `doctor`, `watch` and the logs. */
export function engineInfo(engine: Engine): EngineInfo {
  const side = sidecarPath()
  const info: EngineInfo = {
    ok: !engine.error && !!engine.db,
    error: engine.error,
    source: engine.attachPath,
    sidecar: side,
    schema: 0,
    docs: 0,
    sessions: 0,
    sidecarBytes: 0,
    walBytes: 0,
    pending: false,
    backlog: 0,
  }
  try {
    info.sidecarBytes = existsSync(side) ? statSync(side).size : 0
    info.walBytes = existsSync(side + "-wal") ? statSync(side + "-wal").size : 0
  } catch {
    /* sizes are best-effort */
  }
  if (!info.ok) return info
  try {
    info.schema = Number(getWm(engine, "schema") || 0)
    info.docs = num(stmt(engine, "SELECT COUNT(*) AS c FROM docs").get()?.c)
    info.sessions = num(stmt(engine, "SELECT COUNT(*) AS c FROM sess_docs").get()?.c)
    info.pending = hasWork(engine)
    info.backlog = hasMsgWork(engine) ? syncBacklog(engine, readMsgWatermark(engine)) : 0
  } catch (e) {
    info.ok = false
    info.error = String(e instanceof Error ? e.message : e)
  }
  return info
}

// -- session metadata (root folding) -----------------------------------------

type SessionMeta = {
  id: string
  title: string
  directory: string
  timeUpdated: number
  parentID: string | null
}

type SessionIndex = {
  stamp: string
  byId: Map<string, SessionMeta>
  roots: Map<string, string>
}

const sessionMeta = {
  cache: new Map<string, SessionIndex>(),
  lastLoad: { ms: 0, hit: false },
  invalidate(engine: Engine) {
    this.cache.delete(engine.attachPath)
  },
  load(engine: Engine): SessionIndex | null {
    const started = performance.now()
    try {
      // COUNT + MAX(time_updated) misses in-place title edits (title changes
      // do not always bump time_updated); TOTAL(length(title)) closes that
      // hole for the cost of one covering scan (~0.2ms at 1.7k sessions).
      const stampRow = engine.src
        .prepare(
          "SELECT COUNT(*) AS c, MAX(time_updated) AS m, TOTAL(LENGTH(title)) AS l FROM session_v2",
        )
        .get() as { c: number; m: number | null; l: number | null } | undefined
      const stamp = `${num(stampRow?.c)}:${num(stampRow?.m)}:${num(stampRow?.l)}`
      const cached = this.cache.get(engine.attachPath)
      if (cached && cached.stamp === stamp) {
        this.lastLoad = { ms: performance.now() - started, hit: true }
        return cached
      }
      const rows = engine.src
        .prepare(
          `SELECT id, title, directory, time_updated, parent_id FROM session_v2 WHERE version LIKE '2.%' AND time_archived IS NULL`,
        )
        .all() as SessionRow[]
      const byId = new Map<string, SessionMeta>()
      for (const r of rows) {
        byId.set(r.id, {
          id: r.id,
          title: r.title || "(untitled)",
          directory: r.directory,
          timeUpdated: num(r.time_updated),
          parentID: r.parent_id ?? null,
        })
      }
      const index: SessionIndex = { stamp, byId, roots: new Map() }
      this.cache.set(engine.attachPath, index)
      this.lastLoad = { ms: performance.now() - started, hit: false }
      return index
    } catch {
      this.lastLoad = { ms: performance.now() - started, hit: false }
      return null
    }
  },
}

/** Root session id: follow parent_id chains within the v2 session set. */
export function rootOf(index: SessionIndex, id: string): string {
  const cache = index.roots
  const chain: string[] = []
  let cur = id
  for (let i = 0; i < 64; i++) {
    const cached = cache.get(cur)
    if (cached) {
      cur = cached
      break
    }
    chain.push(cur)
    const meta = index.byId.get(cur)
    const parent = meta?.parentID
    if (!parent || !index.byId.has(parent)) break
    cur = parent
  }
  for (const node of chain) cache.set(node, cur)
  return cur
}

/** Root session id for one session (current-session marker in the UI). */
export function rootSession(engine: Engine, sessionID: string): string {
  const index = sessionMeta.load(engine)
  return index ? rootOf(index, sessionID) : sessionID
}

// -- search ------------------------------------------------------------------

function escapeLike(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_")
}

/**
 * Wide code points as one regex, same ranges as isWideChar. Used for bulk
 * spacing; the per-character helper stays for layout and term parsing.
 */
const WIDE_CHAR_RE =
  /[\u{1100}-\u{115F}\u{2E80}-\u{A4CF}\u{AC00}-\u{D7A3}\u{F900}-\u{FAFF}\u{FE30}-\u{FE4F}\u{FF00}-\u{FF60}\u{FFE0}-\u{FFE6}\u{1F300}-\u{1FAFF}]/gu

/**
 * The same content with every CJK char spaced apart, so the unicode61
 * tokenizer sees each character as one token; any 1-2 char CJK sequence then
 * becomes an adjacent-token phrase. ASCII runs stay whole words.
 */
export function spacedCjk(text: string): string {
  // Pad every wide char and collapse other whitespace. U+3000 is itself a
  // wide char, so keep it as a token rather than collapsing it away.
  return text.replace(WIDE_CHAR_RE, " $& ").replace(/[^\S\u3000]+/g, " ").trim()
}

/**
 * FTS expression for one short (<3 chars) term over msgfts_cjk: CJK chars
 * form an adjacency phrase; an ASCII run matches as a word prefix.
 */
export function shortTermExpr(term: string): string {
  const tokens: string[] = []
  let ascii = ""
  const flush = () => {
    if (ascii) {
      tokens.push(ascii)
      ascii = ""
    }
  }
  for (const ch of term) {
    const cp = ch.codePointAt(0) ?? 0
    if (isWideChar(cp)) {
      flush()
      tokens.push(ch)
    } else if (/[\p{L}\p{N}_]/u.test(ch)) {
      ascii += ch
    } else flush()
  }
  flush()
  if (tokens.length === 0) return `"${term.replace(/"/g, '""')}"`
  if (tokens.length === 1) {
    const only = tokens[0]
    // A bare `OR*` / `AND*` is parsed as an FTS operator and throws; quoting the
    // token keeps the prefix behaviour (`"OR"*`).
    return /^[\p{L}\p{N}_]+$/u.test(only) ? `"${only.replace(/"/g, '""')}"*` : `"${only}"`
  }
  return `"${tokens.map((t) => t.replace(/"/g, '""')).join(" ")}"`
}

export type QueryTerm = { text: string; phrase: boolean }
/** One AND group; `a b | c` yields two groups (OR of two ANDs). */
export type QueryGroup = { trigram: string[]; unigram: QueryTerm[] }
export type ParsedQuery = {
  groups: QueryGroup[]
  exclude: string[]
  /** Lower/upper session-updated bounds in ms from after:/before:/@7d. */
  after?: number
  before?: number
}

const DAY_MS = 86_400_000

/**
 * Strip bytes that cannot be represented in an FTS expression: NUL truncates
 * the SQL string, and lone surrogates make FTS5 raise "unterminated string".
 * Control whitespace becomes a space so quoted phrases keep their word gaps.
 */
function cleanTerm(text: string): string {
  let out = ""
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0
    if (cp === 0) continue
    if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f)) {
      if (cp === 0x09 || cp === 0x0a || cp === 0x0b || cp === 0x0c || cp === 0x0d) out += " "
      continue
    }
    if (cp >= 0xd800 && cp <= 0xdfff) continue
    out += ch
  }
  return out.trim()
}

/** Local-midnight timestamp for a calendar position (Date() handles overflow). */
function localBoundary(year: number, month: number, day: number): number {
  return new Date(year, month, day, 0, 0, 0, 0).getTime()
}

/**
 * Parse an `after:`/`before:` value. `YYYY`, `YYYY-MM`, `YYYY-MM-DD` mean the
 * local calendar unit (`before` snaps to the end of that unit); anything else
 * falls back to Date.parse, so full ISO timestamps also work.
 */
function parseTimeValue(raw: string, upper: boolean): number | null {
  let match = /^(\d{4})$/.exec(raw)
  if (match) {
    const year = Number(match[1])
    return upper ? localBoundary(year + 1, 0, 1) - 1 : localBoundary(year, 0, 1)
  }
  match = /^(\d{4})-(\d{2})$/.exec(raw)
  if (match) {
    const year = Number(match[1])
    const month = Number(match[2])
    // Reject 2026-13 instead of silently rolling into the next year.
    if (month < 1 || month > 12) return null
    return upper ? localBoundary(year, month, 1) - 1 : localBoundary(year, month - 1, 1)
  }
  match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw)
  if (match) {
    const year = Number(match[1])
    const month = Number(match[2])
    const day = Number(match[3])
    if (month < 1 || month > 12 || day < 1 || day > 31) return null
    // Date() rolls 2026-02-31 into March; compare it back and reject.
    const probe = new Date(year, month - 1, day)
    if (probe.getMonth() !== month - 1 || probe.getDate() !== day) return null
    return upper ? localBoundary(year, month - 1, day + 1) - 1 : localBoundary(year, month - 1, day)
  }
  const iso = Date.parse(raw)
  return Number.isFinite(iso) ? iso : null
}

/** `@30m`, `@12h`, `@7d`, `@2w` → lower bound in ms. */
function parseRelative(raw: string, now: number): number | null {
  const match = /^@(\d+)([mhdw])$/.exec(raw)
  if (!match) return null
  const count = Number(match[1])
  const unit = { m: 60_000, h: 3_600_000, d: DAY_MS, w: 7 * DAY_MS }[match[2] as "m" | "h" | "d" | "w"]
  return count > 0 ? now - count * unit : null
}

/** Split on unquoted `|` into OR groups. */
function splitOrGroups(q: string): string[] {
  const groups: string[] = []
  let current = ""
  let quoted = false
  for (const ch of q) {
    if (ch === '"') {
      quoted = !quoted
      current += ch
      continue
    }
    if (!quoted && ch === "|") {
      groups.push(current)
      current = ""
      continue
    }
    current += ch
  }
  groups.push(current)
  return groups.map((group) => group.trim()).filter(Boolean)
}

/**
 * Split a query into OR groups of terms. Terms of >= 3 code points use the
 * trigram index; short or quoted terms use the unigram/phrase table. `-term`
 * exclusions apply to every group. `after:`/`before:`/`@7d` become time
 * filters instead of search terms.
 */
export function tokenize(q: string, now = Date.now()): ParsedQuery {
  const groups: QueryGroup[] = []
  const exclude: string[] = []
  const filter: { after?: number; before?: number } = {}
  const pattern = /(-?)"([^"]*)"|(-?)(\S+)/g
  for (const part of splitOrGroups(q)) {
    const trigram: string[] = []
    const unigram: QueryTerm[] = []
    for (const match of part.matchAll(pattern)) {
      const negative = Boolean(match[1] || match[3])
      const quoted = match[2] !== undefined
      const raw = quoted ? match[2] : match[4] ?? ""
      // Time filters are modifiers, not search terms. A leading "-" makes the
      // word an exclusion instead (-after:x excludes the literal text).
      if (!quoted && !negative) {
        if (/^after:/i.test(raw)) {
          const value = parseTimeValue(raw.slice(6), false)
          if (value != null) filter.after = value
          continue
        }
        if (/^before:/i.test(raw)) {
          const value = parseTimeValue(raw.slice(7), true)
          if (value != null) filter.before = value
          continue
        }
        if (raw.startsWith("@")) {
          const value = parseRelative(raw, now)
          if (value != null) {
            filter.after = value
            continue
          }
        }
      }
      const text = cleanTerm(raw)
      if (!text) continue
      if (negative) {
        exclude.push(text)
        continue
      }
      if (quoted) {
        unigram.push({ text, phrase: true })
        continue
      }
      if ([...text].length >= 3) trigram.push(text)
      else unigram.push({ text, phrase: false })
    }
    if (trigram.length || unigram.length) groups.push({ trigram, unigram })
  }
  return { groups, exclude, ...filter }
}

/** Every positive term across OR groups, for snippet highlighting. */
export function highlightTerms(parsed: ParsedQuery): string[] {
  const terms: string[] = []
  for (const group of parsed.groups) {
    terms.push(...group.trigram, ...group.unigram.map((term) => term.text))
  }
  return terms
}

function quoteFts(text: string): string {
  return `"${text.replace(/"/g, '""')}"`
}

/** Exact phrase for a quoted term (quoting always means adjacency). */
function phraseExpr(text: string): string {
  // Pure ASCII words are whole tokens in msgfts_cjk, so quoting is exact.
  // Anything with CJK/punctuation goes through spacedCjk: msgfts_cjk stores
  // each CJK char as its own token, so "钱包退款" becomes "钱 包 退 款".
  if (/^[\p{L}\p{N}_]+$/u.test(text) && ![...text].some((ch) => isWideChar(ch.codePointAt(0) ?? 0))) {
    return quoteFts(text)
  }
  const tokens = spacedCjk(text).split(/\s+/).filter(Boolean)
  return tokens.length ? `"${tokens.map((token) => token.replace(/"/g, '""')).join(" ")}"` : quoteFts(text)
}

const RECENT_LIMIT = 100
const MATCH_ROW_LIMIT = 500

const WINDOW_NORMALIZE_LIMIT = 32_768

function oneLine(text: string): string {
  return text.replace(/[\r\n\t\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim()
}

/** Earliest case-insensitive occurrence of any term in raw text. */
function earliestMatch(text: string, terms: string[]): { index: number; length: number } | null {
  const lower = text.toLowerCase()
  let index = -1
  let length = 0
  for (const term of terms) {
    if (!term) continue
    const needle = term.toLowerCase()
    const at = lower.indexOf(needle)
    if (at >= 0 && (index < 0 || at < index || (at === index && needle.length > length))) {
      index = at
      length = needle.length
    }
  }
  return index < 0 ? null : { index, length }
}

/** Window one already-normalized line around the earliest term occurrence. */
function windowLine(line: string, terms: string[], max: number): string {
  if (!line) return ""
  const lower = line.toLowerCase()
  let pos = -1
  for (const t of terms) {
    const i = lower.indexOf(t.toLowerCase())
    if (i >= 0 && (pos < 0 || i < pos)) pos = i
  }
  if (line.length <= max) return line
  if (pos < 0) return line.slice(0, max - 1) + "…"
  const start = Math.max(0, Math.min(pos - Math.floor(max / 4), line.length - max + 2))
  return (start > 0 ? "…" : "") + line.slice(start, start + max - 2) + (start + max - 2 < line.length ? "…" : "")
}

/** Window around the earliest term occurrence, as one sanitized line. */
function windowFor(text: string, terms: string[], max: number): string {
  if (!text) return ""
  if (text.length > WINDOW_NORMALIZE_LIMIT) {
    // Normalizing a multi-hundred-KB document to show ~140 columns is
    // wasteful. Locate the earliest match in the raw text and normalize only
    // a slice around it; boundary whitespace may differ from a full pass.
    const hit = earliestMatch(text, terms)
    const context = Math.max(64, max * 2)
    const start = hit ? Math.max(0, hit.index - context) : 0
    const end = Math.min(text.length, hit ? hit.index + hit.length + context : max * 4)
    const line = (start > 0 ? "…" : "") + oneLine(text.slice(start, end)) + (end < text.length ? "…" : "")
    return windowLine(line, terms, max)
  }
  return windowLine(oneLine(text), terms, max)
}

/**
 * Sidecar-local WHERE tail: `-term` exclusions only. Scope, archived state and
 * time bounds are session metadata that lives in the source database, so they
 * are applied in JS after the FTS query (see `inScope`).
 */
function docConditions(parsed: ParsedQuery): { sql: string; args: unknown[] } {
  const conds: string[] = []
  const args: unknown[] = []
  for (const term of parsed.exclude) {
    conds.push("d.text NOT LIKE ? ESCAPE '\\'")
    args.push(`%${escapeLike(term)}%`)
  }
  return { sql: conds.length ? conds.join(" AND ") : "1 = 1", args }
}

type TermRows = { rows: MatchRow[]; path: SearchMetrics["path"]; capped: boolean }

/** Run one AND group through the best available FTS path. */
function runTermQuery(engine: Engine, group: QueryGroup, cond: { sql: string; args: unknown[] }): TermRows {
  const longExpr = group.trigram.map(quoteFts).join(" AND ")
  const shortExpr = group.unigram
    .map((term) => (term.phrase ? phraseExpr(term.text) : shortTermExpr(term.text)))
    .join(" AND ")
  if (!longExpr && !shortExpr) return { rows: [], path: "none", capped: false }
  const selectCols = `SELECT d.session_id AS session_id, d.doc_key AS doc_key,
                             d.text AS text, d.kind AS kind`
  let rows: MatchRow[] = []
  let path: SearchMetrics["path"] = "none"
  if (longExpr && shortExpr) {
    path = "both"
    // Long terms narrow via the trigram table; short terms filter the same
    // docs through the CJK-unigram table, so both must hit one document.
    rows = stmt(
      engine,
      `${selectCols}, bm25(msgfts_cjk) AS score
       FROM msgfts_cjk f JOIN docs d ON d.id = f.rowid
       WHERE msgfts_cjk MATCH ?
         AND d.id IN (SELECT rowid FROM msgfts WHERE msgfts MATCH ?)
         AND ${cond.sql}
       ORDER BY score
       LIMIT ${MATCH_ROW_LIMIT}`,
      "search",
    ).all(shortExpr, longExpr, ...cond.args) as MatchRow[]
  } else if (shortExpr) {
    path = "unigram"
    // A single-token expression — one ascii prefix ("a"*), one CJK char
    // ("你"*) or a token distilled from punctuation ("A+" → "a"*) — matches a
    // huge share of all docs; bm25 over every match costs 100ms+. Scan newest
    // docs first instead (fts rowid DESC is a native reverse scan) and let
    // the per-session ranking weigh the 500 sampled docs. A multi-token
    // phrase always contains a space, so that (not a raw-term regex) is the
    // reliable test.
    const broad = !longExpr && group.unigram.length === 1 && !group.unigram[0].phrase && !shortExpr.includes(" ")
    rows = stmt(
      engine,
      `${selectCols}, ${broad ? "0" : "bm25(msgfts_cjk)"} AS score
       FROM msgfts_cjk f JOIN docs d ON d.id = f.rowid
       WHERE msgfts_cjk MATCH ?
         AND ${cond.sql}
       ORDER BY ${broad ? "f.rowid DESC" : "score"}
       LIMIT ${MATCH_ROW_LIMIT}`,
      "search",
    ).all(shortExpr, ...cond.args) as MatchRow[]
  } else {
    path = "trigram"
    rows = stmt(
      engine,
      `${selectCols}, bm25(msgfts) AS score
       FROM msgfts f JOIN docs d ON d.id = f.rowid
       WHERE msgfts MATCH ?
         AND ${cond.sql}
       ORDER BY score
       LIMIT ${MATCH_ROW_LIMIT}`,
      "search",
    ).all(longExpr, ...cond.args) as MatchRow[]
  }
  return { rows, path, capped: rows.length >= MATCH_ROW_LIMIT }
}

export function search(
  engine: Engine,
  scope: Scope,
  cwd: string,
  query: string,
  limit = RECENT_LIMIT,
): SearchResult {
  const zero: SearchMetrics = { syncMs: 0, queryMs: 0, groupMs: 0, rows: 0 }
  if (engine.error || !engine.db) {
    return { hits: [], pending: false, ok: false, error: engine.error ?? "engine unavailable", metrics: zero }
  }
  // Bounded catch-up first, so fresh messages are findable immediately.
  const syncStarted = performance.now()
  const pending = syncIndex(engine)
  // Deleted sessions otherwise keep their text in the sidecar until a manual
  // `prune`; the stale scan is ~0.8ms, so run it rarely and opportunistically.
  if (!pending && !engine.error) maybePruneIndex(engine)
  const syncMs = performance.now() - syncStarted
  // A non-busy sync/prune failure poisons the engine; do not answer this call
  // from the now-stale index as if nothing happened.
  if (engine.error) {
    return { hits: [], pending, ok: false, error: engine.error, metrics: { ...zero, syncMs } }
  }
  const q = query.trim()
  const parsed: ParsedQuery = q ? tokenize(q) : { groups: [], exclude: [] }
  if (!parsed.groups.length) {
    // Only a time filter (`@7d`, `after:…`) still lists recent sessions.
    const recent = recentSessions(engine, scope, cwd, limit, parsed)
    return {
      hits: recent.hits,
      pending,
      ok: !recent.error,
      error: recent.error,
      metrics: { ...zero, syncMs, after: parsed.after, before: parsed.before },
    }
  }

  const index = sessionMeta.load(engine)
  const metaMs = sessionMeta.lastLoad.ms
  const metaHit = sessionMeta.lastLoad.hit
  if (!index) {
    return {
      hits: [],
      pending,
      ok: false,
      error: "session metadata unavailable",
      metrics: { ...zero, syncMs, metaMs, metaHit },
    }
  }

  const queryStarted = performance.now()
  const cond = docConditions(parsed)
  let rows: MatchRow[] = []
  let path: SearchMetrics["path"] = "none"
  let capped = false
  let error: string | undefined
  // Scope, archived state and time bounds live in the source database, which
  // is a separate connection from the sidecar; apply them here instead of
  // joining across databases.
  const inScope = (sessionId: string): boolean => {
    const meta = index.byId.get(sessionId)
    if (!meta) return false
    if (scope === "dir" && meta.directory !== cwd) return false
    if (parsed.after != null && meta.timeUpdated < parsed.after) return false
    if (parsed.before != null && meta.timeUpdated > parsed.before) return false
    return true
  }
  try {
    for (const group of parsed.groups) {
      const result = runTermQuery(engine, group, cond)
      if (result.path !== "none") {
        path = path === "none" || path === result.path ? result.path : "mixed"
      }
      capped = capped || result.capped
      // OR groups compare against each other: bm25 values from different FTS
      // expressions are not on one scale, so degrade each group to in-group
      // rank (0 = best) before merging.
      if (parsed.groups.length > 1) {
        const count = result.rows.length
        for (let i = 0; i < count; i++) result.rows[i].score = count <= 1 ? 0 : i / (count - 1)
      }
      rows.push(...result.rows.filter((row) => inScope(row.session_id)))
    }
  } catch (e) {
    error = String(e instanceof Error ? e.message : e)
    rows = []
  }
  // A document can hit several OR groups; keep its best-scored copy.
  if (!error) {
    const best = new Map<string, MatchRow>()
    for (const row of rows) {
      const prev = best.get(row.doc_key)
      if (!prev || row.score < prev.score) best.set(row.doc_key, row)
    }
    rows = [...best.values()]
  }

  const queryMs = performance.now() - queryStarted
  const terms = parsed.groups.flatMap((group) => [...group.trigram, ...group.unigram.map((term) => term.text)])
  const base: SearchMetrics = {
    syncMs,
    queryMs,
    groupMs: 0,
    rows: rows.length,
    limit,
    groups: parsed.groups.length,
    metaMs,
    metaHit,
    path,
    excluded: parsed.exclude.length,
    terms: terms.length,
    phrases: parsed.groups.reduce((sum, group) => sum + group.unigram.filter((term) => term.phrase).length, 0),
    after: parsed.after,
    before: parsed.before,
  }
  if (error) return { hits: [], pending, ok: false, error, metrics: base }

  const groupStarted = performance.now()
  // Title-carrying sessions join from the live table even when no doc matched.
  const titleResult = titleMatches(engine, parsed, scope, cwd)
  if (titleResult.error) return { hits: [], pending, ok: false, error: titleResult.error, metrics: base }
  const titleRows = titleResult.rows
  for (const tr of titleRows) {
    rows.push({
      session_id: tr.id,
      doc_key: `title:${tr.id}`,
      text: tr.title || "",
      kind: "title",
      score: 0,
    })
  }
  const grouped = groupSessions(engine, index, rows, terms, limit)
  return {
    hits: grouped.hits,
    pending,
    ok: true,
    metrics: {
      ...base,
      groupMs: performance.now() - groupStarted,
      titleRows: titleRows.length,
      folded: grouped.folded,
      capped,
    },
  }
}

function recentSessions(
  engine: Engine,
  scope: Scope,
  cwd: string,
  limit: number,
  filter: Pick<ParsedQuery, "after" | "before">,
): { hits: Hit[]; error?: string } {
  try {
    const index = sessionMeta.load(engine)
    if (!index) return { hits: [] }
    const conds = ["time_archived IS NULL", "version LIKE '2.%'"]
    const args: unknown[] = []
    if (scope === "dir") {
      conds.push("directory = ?")
      args.push(cwd)
    }
    if (filter.after != null) {
      conds.push("time_updated >= ?")
      args.push(filter.after)
    }
    if (filter.before != null) {
      conds.push("time_updated <= ?")
      args.push(filter.before)
    }
    // Fold subagent rows into roots; a raw limit*N page can underfill when
    // many recent sessions are children, so page by (time_updated, id) until
    // enough distinct roots are collected.
    const batch = Math.max(limit * 3, 100)
    const seen = new Set<string>()
    const hits: Hit[] = []
    let cursorT = Number.MAX_SAFE_INTEGER
    let cursorId = "\uffff"
    while (hits.length < limit) {
      const rows = srcStmt(
        engine,
        `SELECT id, title, directory, time_updated, parent_id FROM session_v2
         WHERE ${conds.join(" AND ")}
           AND (time_updated < ? OR (time_updated = ? AND id < ?))
         ORDER BY time_updated DESC, id DESC LIMIT ?`,
      ).all(...args, cursorT, cursorT, cursorId, batch) as SessionRow[]
      if (!rows.length) break
      for (const row of rows) {
        const root = rootOf(index, row.id)
        if (seen.has(root)) continue
        seen.add(root)
        const meta = index.byId.get(root)
        if (!meta) continue
        hits.push({
          sessionId: root,
          title: meta.title,
          directory: meta.directory,
          timeUpdated: meta.timeUpdated,
          msgCount: 0,
          promptHits: 0,
          replyHits: 0,
          subSessions: 0,
          snippet: "",
          score: 0,
        })
        if (hits.length >= limit) break
      }
      if (rows.length < batch) break
      const last = rows[rows.length - 1]
      cursorT = num(last.time_updated)
      cursorId = last.id
    }
    return { hits }
  } catch (e) {
    // A failing recent-list query must not look like an empty history.
    return { hits: [], error: String(e instanceof Error ? e.message : e) }
  }
}

type Folded = {
  root: string
  msgCount: number
  promptHits: number
  replyHits: number
  titleHit: boolean
  bestScore: number
  bestText: string
  timeUpdated: number
  children: Set<string>
}

/** Rank sessions: fold subagent hits into roots, then blend the signals. */
function groupSessions(
  engine: Engine,
  index: SessionIndex,
  rows: MatchRow[],
  terms: string[],
  limit: number,
): { hits: Hit[]; folded: number } {
  if (rows.length === 0) return { hits: [], folded: 0 }

  const folded = new Map<string, Folded>()
  for (const row of rows) {
    const root = rootOf(index, row.session_id)
    const cur = folded.get(root)
    const isTitle = row.kind === "title"
    if (cur) {
      if (isTitle) cur.titleHit = true
      else if (row.kind === "user" || row.kind === "compaction") {
        cur.msgCount++
        cur.promptHits++
      } else {
        cur.msgCount++
        cur.replyHits++
      }
      if (row.kind !== "title" && row.score < cur.bestScore) {
        cur.bestScore = row.score
        cur.bestText = row.text
      }
      if (row.session_id !== root) cur.children.add(row.session_id)
      continue
    }
    folded.set(root, {
      root,
      msgCount: isTitle ? 0 : 1,
      promptHits: !isTitle && (row.kind === "user" || row.kind === "compaction") ? 1 : 0,
      replyHits: !isTitle && row.kind !== "user" && row.kind !== "compaction" ? 1 : 0,
      titleHit: isTitle,
      bestScore: isTitle ? 0 : row.score,
      bestText: row.text,
      timeUpdated: index.byId.get(root)?.timeUpdated ?? 0,
      children: new Set(row.session_id !== root ? [row.session_id] : []),
    })
  }

  // BM25 normalization across the folded surface: more negative = better.
  // Title-only rows (msgCount 0) carry no document score and are skipped.
  let bestBm25 = Infinity
  let worstBm25 = -Infinity
  for (const f of folded.values()) {
    if (f.msgCount === 0) continue
    if (f.bestScore < bestBm25) bestBm25 = f.bestScore
    if (f.bestScore > worstBm25) worstBm25 = f.bestScore
  }

  // One query for every folded session instead of one query per hit. Tool
  // digests are excluded from the density denominator: shell-heavy sessions
  // otherwise carry hundreds of tool docs and a relevant prompt hit is
  // diluted to ~0, which buried exactly the sessions worth surfacing. The
  // `docs_session_kind_idx` index keeps this a covering range scan.
  const roots = [...folded.keys()]
  const logicalDocs = new Map<string, number>()
  for (let offset = 0; offset < roots.length; offset += 400) {
    const slice = roots.slice(offset, offset + 400)
    const placeholders = slice.map(() => "?").join(",")
    const counted = stmt(
      engine,
      `SELECT session_id, COUNT(*) AS docs FROM docs
       WHERE session_id IN (${placeholders}) AND kind <> 'tool' AND chunk_idx = 0
       GROUP BY session_id`,
      "search",
    ).all(...slice) as Array<{ session_id: string; docs: number }>
    for (const row of counted) logicalDocs.set(row.session_id, num(row.docs))
  }

  const now = Date.now()
  const hits: Hit[] = []
  for (const f of folded.values()) {
    const meta = index.byId.get(f.root)
    if (!meta) continue
    const docCount = Math.max(1, logicalDocs.get(f.root) ?? 0)
    const bm25N =
      f.msgCount === 0
        ? 0.25 // title-only hit
        : !Number.isFinite(bestBm25) || bestBm25 === worstBm25
          ? 0.5
          : (worstBm25 - f.bestScore) / (worstBm25 - bestBm25)
    const density = Math.min(1, f.msgCount / docCount)
    const ageDays = Math.max(0, (now - f.timeUpdated) / 86_400_000)
    const recency = 1 / (1 + ageDays / RECENCY_DAYS)
    const promptSignal = Math.min(1, f.promptHits / 2)
    const score =
      WEIGHTS.bm25 * bm25N + WEIGHTS.density * density + WEIGHTS.recency * recency + WEIGHTS.prompt * promptSignal
    hits.push({
      sessionId: f.root,
      title: meta.title,
      directory: meta.directory,
      timeUpdated: f.timeUpdated,
      msgCount: f.msgCount,
      promptHits: f.promptHits,
      replyHits: f.replyHits,
      subSessions: f.children.size,
      snippet: windowFor(f.bestText, terms, 140),
      score,
    })
  }
  hits.sort((a, b) => b.score - a.score || b.timeUpdated - a.timeUpdated)
  return { hits: hits.slice(0, limit), folded: folded.size }
}

/** Sessions whose title matches any OR group (both scope and time filters). */
function titleMatches(
  engine: Engine,
  parsed: ParsedQuery,
  scope: Scope,
  cwd: string,
): { rows: SessionRow[]; error?: string } {
  const conds = ["time_archived IS NULL", "title IS NOT NULL", "version LIKE '2.%'"]
  const args: unknown[] = []
  if (scope === "dir") {
    conds.push("directory = ?")
    args.push(cwd)
  }
  if (parsed.after != null) {
    conds.push("time_updated >= ?")
    args.push(parsed.after)
  }
  if (parsed.before != null) {
    conds.push("time_updated <= ?")
    args.push(parsed.before)
  }
  // `-term` must exclude title hits too: the UI presents them as the same
  // result, and the README promises "documents containing the word".
  for (const term of parsed.exclude) {
    conds.push("title NOT LIKE ? ESCAPE '\\'")
    args.push(`%${escapeLike(term)}%`)
  }
  const byId = new Map<string, SessionRow>()
  try {
    for (const group of parsed.groups) {
      const terms = [...group.trigram, ...group.unigram.map((term) => term.text)]
      if (!terms.length) continue
      const titleSql = terms.map(() => "title LIKE ? ESCAPE '\\'").join(" AND ")
      // Titles are matched with LIKE while documents go through FTS, so this
      // is the only path that can surface a session whose body never mentions
      // the terms. 100 per group is above the UI result cap, so a normal query
      // no longer truncates silently.
      const rows = srcStmt(
        engine,
        `SELECT id, title, directory, time_updated, parent_id FROM session_v2
         WHERE ${conds.join(" AND ")} AND ${titleSql}
         ORDER BY time_updated DESC
         LIMIT 100`,
      ).all(...args, ...terms.map((term) => `%${escapeLike(term)}%`)) as SessionRow[]
      for (const row of rows) if (!byId.has(row.id)) byId.set(row.id, row)
    }
    return { rows: [...byId.values()] }
  } catch (e) {
    // A failed title query must not silently look like "no title matches".
    return { rows: [], error: String(e instanceof Error ? e.message : e) }
  }
}

// -- maintenance -------------------------------------------------------------

/** Drop docs of sessions that no longer exist (or left the v2 set). */
export function pruneIndex(engine: Engine): { removed: number } {
  if (engine.error || !engine.db) return { removed: 0 }
  let removed = 0
  try {
    // Live ids come from the read-only source connection; compare them here
    // rather than joining across two database connections.
    const live = new Set(
      (srcStmt(engine, "SELECT id FROM session_v2 WHERE version LIKE '2.%'").all() as Array<{ id: string }>).map(
        (row) => row.id,
      ),
    )
    const known = stmt(
      engine,
      `SELECT DISTINCT session_id FROM (
         SELECT session_id FROM docs
         UNION SELECT session_id FROM sess_docs
         UNION SELECT session_id FROM sess_wm
       )`,
    ).all() as StaleSession[]
    const stale = known.filter((row) => !live.has(row.session_id))
    // The common case is clean; do not take a write transaction for it.
    if (!stale.length) return { removed: 0 }
    const tx = engine.db.transaction(() => {
      const delDocs = engine.db.prepare(
        "SELECT id, text, cjk_text, session_id, doc_key, chunk_idx FROM docs WHERE session_id = ?",
      )
      for (const { session_id } of stale) {
        for (const doc of delDocs.all(session_id) as FtsDeleteRow[]) {
          engine.db.run(
            "INSERT INTO msgfts(msgfts, rowid, text, session_id, doc_key) VALUES ('delete', ?, ?, ?, ?)",
            [doc.id, doc.text, doc.session_id, doc.doc_key],
          )
          engine.db.run(
            "INSERT INTO msgfts_cjk(msgfts_cjk, rowid, cjk_text, session_id, doc_key) VALUES ('delete', ?, ?, ?, ?)",
            [doc.id, doc.cjk_text, doc.session_id, doc.doc_key],
          )
        }
        engine.db.run("DELETE FROM docs WHERE session_id = ?", [session_id])
        engine.db.run("DELETE FROM sess_docs WHERE session_id = ?", [session_id])
        engine.db.run("DELETE FROM sess_wm WHERE session_id = ?", [session_id])
        removed += 1
      }
    })
    tx.immediate()
    sessionMeta.invalidate(engine)
  } catch (e) {
    const message = String(e instanceof Error ? e.message : e)
    if (!BUSY_RE.test(message)) engine.error = message
  }
  return { removed }
}

/** Run pruneIndex at most once per six hours from the search hot path. */
function maybePruneIndex(engine: Engine): void {
  const now = Date.now()
  if (now - lastPruneAt < PRUNE_INTERVAL_MS) return
  lastPruneAt = now
  pruneIndex(engine)
}

export function vacuumIndex(engine: Engine): boolean {
  if (engine.error || !engine.db) return false
  try {
    engine.db.run("VACUUM")
    // Merge the FTS segments that in-place streaming updates leave behind.
    // Best-effort: the vacuum result is still useful if optimize fails.
    try {
      engine.db.run("INSERT INTO msgfts(msgfts) VALUES('optimize')")
      engine.db.run("INSERT INTO msgfts_cjk(msgfts_cjk) VALUES('optimize')")
    } catch {
      /* segment merge is optional */
    }
    return true
  } catch {
    return false
  }
}

/** Full cold build; used by the CLI builder and the background builder. */
export function buildAll(engine: Engine, progress?: (done: number) => void): EngineStatus {
  if (engine.error) return { ok: false, error: engine.error, indexedMessages: 0, pending: false, backlog: 0 }
  for (let done = false; !done; ) {
    done = !syncIndex(engine)
    // A busy sidecar reports pending work; yield instead of spinning.
    if (!done && lastSync.busy && typeof Bun !== "undefined") Bun.sleepSync(25)
    progress?.(engineStatus(engine).indexedMessages)
  }
  pruneIndex(engine)
  return engineStatus(engine)
}

// -- agent-facing ------------------------------------------------------------

/** Local "YYYY-MM-DD HH:mm" stamp; agent output should match the user's clock. */
export function localStamp(ms: number): string {
  const date = new Date(ms)
  const pad = (value: number) => String(value).padStart(2, "0")
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(
    date.getMinutes(),
  )}`
}

/** Plain-text digest of the top hits, shaped for a tool response. */
export function formatHitsForAgent(hits: Hit[], pending: boolean): string {
  if (!hits.length) return pending ? "(index still catching up — no matches yet)" : "(no matching sessions)"
  const lines = hits.map((h, i) => {
    const date = localStamp(h.timeUpdated)
    const docHits = h.promptHits + h.replyHits
    // A title-only hit has no document matches; "0 hits" reads like a bug.
    const counts = `${docHits ? `${docHits} hits` : "title match"}${
      h.subSessions ? ` · ${h.subSessions} subagent session(s)` : ""
    }`
    return [
      `${i + 1}. ${oneLine(h.title) || "(untitled)"}`,
      `   session: ${h.sessionId}`,
      `   directory: ${oneLine(h.directory)}`,
      `   updated: ${date} · ${counts}`,
      h.snippet ? `   snippet: ${oneLine(h.snippet)}` : undefined,
    ]
      .filter(Boolean)
      .join("\n")
  })
  return lines.join("\n\n") + (pending ? "\n\n(index still catching up; results may be partial)" : "")
}

export type AgentSearchResult = {
  text: string
  ok: boolean
  hits: number
  pending: boolean
  metrics: SearchMetrics
  error?: string
}

/** Search entry point for the server-side tool. */
export function searchForAgent(
  query: string,
  limit = 10,
  directory?: string,
  since?: string,
  until?: string,
): AgentSearchResult {
  const engine = openEngine()
  if (engine.error) {
    return {
      text: `session-finder unavailable: ${engine.error}`,
      ok: false,
      hits: 0,
      pending: false,
      error: engine.error,
      metrics: { syncMs: 0, queryMs: 0, groupMs: 0, rows: 0 },
    }
  }
  const scope: Scope = directory ? "dir" : "anywhere"
  const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(Math.trunc(limit), 25)) : 10
  // Structured bounds ride the same parser as the dialog syntax, so the tool
  // and the UI share one date grammar (YYYY, YYYY-MM, YYYY-MM-DD, ISO).
  const parts = [query.trim()]
  if (since) parts.push(`after:${since}`)
  if (until) parts.push(`before:${until}`)
  const result = search(engine, scope, directory ?? "", parts.filter(Boolean).join(" "), safeLimit)
  return {
    text: result.ok
      ? formatHitsForAgent(result.hits, result.pending)
      : `session-finder error: ${result.error ?? "search failed"}`,
    ok: result.ok,
    hits: result.hits.length,
    pending: result.pending,
    metrics: result.metrics,
    error: result.error,
  }
}