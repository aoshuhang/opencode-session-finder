/**
 * session-finder test suite (bun test tests/session-finder.test.ts).
 *
 * Covers the pure text helpers and an integration pass over a synthetic
 * opencode database: v1/archived exclusion, title matching, subagent folding
 * and the prompt-weighted ranking, plus prune of deleted sessions.
 */

import { afterAll, describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  SCHEMA_VERSION,
  buildAll,
  engineInfo,
  engineStatus,
  formatHitsForAgent,
  highlightTerms,
  messageText,
  openEngine,
  pruneIndex,
  resetEngineCache,
  search,
  sidecarPath,
  spacedCjk,
  syncIndex,
  syncSnapshot,
  tokenize,
} from "../engine.ts"
import { displayWidth, relativeAge, snippetRuns, truncateCols } from "../layout.ts"
import { logEvent, queryFields, readLogTail } from "../log.ts"

const cacheDir = mkdtempSync(join(tmpdir(), "session-finder-cache-"))
const workDir = mkdtempSync(join(tmpdir(), "session-finder-src-"))
const dbPath = join(workDir, "opencode.db")
process.env.SESSION_FINDER_CACHE = cacheDir
process.env.SESSION_FINDER_LOG_DIR = cacheDir

const now = Date.now()
const HOUR = 3_600_000

function createSchema(db: Database): void {
  db.exec(`
    CREATE TABLE session_v2 (
      id TEXT PRIMARY KEY, project_id TEXT, parent_id TEXT, directory TEXT,
      title TEXT, version TEXT, time_created INTEGER, time_updated INTEGER,
      time_archived INTEGER
    );
    CREATE TABLE session_message (
      id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER,
      time_created INTEGER, time_updated INTEGER, data TEXT
    );
    CREATE TABLE session_part (
      message_id TEXT, ordinal INTEGER, session_id TEXT, type TEXT,
      time_created INTEGER, time_updated INTEGER, data TEXT
    );
  `)
}

function seedSource(): void {
  const db = new Database(dbPath)
  createSchema(db)
  const session = db.prepare(
    "INSERT INTO session_v2(id, project_id, parent_id, directory, title, version, time_created, time_updated, time_archived) VALUES (?, 'p', ?, ?, ?, ?, ?, ?, ?)",
  )
  const msg = db.prepare(
    "INSERT INTO session_message(id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
  )
  const userText = (text: string) => JSON.stringify({ time: { created: now }, text, files: [], agents: [] })
  const assistantBlocks = (...texts: string[]) =>
    JSON.stringify({ time: { created: now }, content: texts.map((text) => ({ type: "text", text })) })

  session.run("s2a", null, "/proj/a", "钱包退款流程", "2.4.3", now - HOUR, now - HOUR, null)
  msg.run("m1", "s2a", "user", 1, now - 5 * HOUR, now - 5 * HOUR, userText("请排查钱包退款失败"))
  msg.run("m2", "s2a", "assistant", 2, now - 4 * HOUR, now - 4 * HOUR, assistantBlocks("退款失败是因为风控拦截"))

  session.run("s2b", null, "/proj/a", "无关会话", "2.4.3", now - HOUR, now - HOUR, null)
  msg.run("m3", "s2b", "user", 1, now - HOUR, now - HOUR, userText("hello world deploy"))

  // v1-era session: must never surface.
  session.run("s2c", null, "/proj/a", "旧会话", "1.19.0", now - HOUR, now - HOUR, null)
  msg.run("m4", "s2c", "user", 1, now - HOUR, now - HOUR, userText("钱包退款 旧数据"))

  // Archived v2 session: filtered out.
  session.run("s2d", null, "/proj/a", "归档会话", "2.4.3", now - HOUR, now - HOUR, now - 1000)
  msg.run("m5", "s2d", "user", 1, now - HOUR, now - HOUR, userText("钱包退款 归档"))

  // Subagent session folding into s2a.
  session.run("s2e", "s2a", "/proj/a", "退款子代理查询", "2.4.3", now - 3 * HOUR, now - 3 * HOUR, null)
  msg.run("m6", "s2e", "user", 1, now - 3 * HOUR, now - 3 * HOUR, userText("子代理 退款 排查"))

  // Title-only match: content never mentions the title words.
  session.run("s2f", null, "/proj/a", "Token统计仪表盘", "2.4.3", now - 2 * HOUR, now - 2 * HOUR, null)
  msg.run("m7", "s2f", "user", 1, now - 2 * HOUR, now - 2 * HOUR, userText("完全不同的内容"))

  // Tool call: only name + input + leading output are indexed.
  db.run(
    "INSERT INTO session_part(message_id, ordinal, session_id, type, time_created, time_updated, data) VALUES ('m2', 5, 's2a', 'tool', ?, ?, ?)",
    [
      now - 4 * HOUR,
      now - 4 * HOUR,
      JSON.stringify({
        type: "tool",
        name: "shell",
        state: { status: "completed", input: { command: "toolcmdunique --flag" }, content: [{ type: "text", text: "tooloutunique ok" }] },
      }),
    ],
  )
  db.close()
}

seedSource()
const engine = openEngine(dbPath)
const built = buildAll(engine)

afterAll(() => {
  resetEngineCache()
  rmSync(cacheDir, { recursive: true, force: true })
  rmSync(workDir, { recursive: true, force: true })
})

describe("build", () => {
  test("engine opens and builds", () => {
    expect(engine.error).toBeUndefined()
    expect(built.ok).toBe(true)
    expect(built.indexedMessages).toBeGreaterThan(0)
    expect(built.pending).toBe(false)
  })

  test("sidecar directory and database are private", () => {
    expect(statSync(cacheDir).mode & 0o777).toBe(0o700)
    expect(statSync(join(cacheDir, "index.db")).mode & 0o777).toBe(0o600)
  })

  test("source database is attached read-only", () => {
    expect(() => engine.db.run("INSERT INTO src.session_v2(id, version) VALUES ('x', '2.4.3')")).toThrow()
  })

  test("engine info and sync snapshot are populated", () => {
    const info = engineInfo(engine)
    expect(info.ok).toBe(true)
    expect(info.schema).toBe(SCHEMA_VERSION)
    expect(info.docs).toBeGreaterThan(0)
    expect(info.sessions).toBeGreaterThan(0)
    expect(info.pending).toBe(false)
    const snap = syncSnapshot()
    expect(snap.at).toBeGreaterThan(0)
    expect(snap.budgetMs).toBeGreaterThan(0)
    expect(snap.pending).toBe(false)
  })
})

describe("search semantics", () => {
  test("matches prompts and folds subagent hits into the root session", () => {
    const result = search(engine, "anywhere", "", "退款")
    expect(result.ok).toBe(true)
    const top = result.hits[0]
    expect(top?.sessionId).toBe("s2a")
    expect(top?.title).toBe("钱包退款流程")
    // user prompt + subagent prompt + assistant reply
    expect(top?.promptHits).toBe(2)
    expect(top?.replyHits).toBe(1)
    expect(top?.subSessions).toBe(1)
    expect(top?.snippet).toContain("退款")
    expect(result.metrics.rows).toBeGreaterThan(0)
    expect(result.metrics.path).toBe("unigram")
    expect(result.metrics.metaHit).toBeDefined()
    expect(result.metrics.folded).toBeGreaterThan(0)
  })

  test("v1-era and archived sessions never surface", () => {
    const result = search(engine, "anywhere", "", "钱包退款")
    const ids = result.hits.map((h) => h.sessionId)
    expect(ids).not.toContain("s2c")
    expect(ids).not.toContain("s2d")
    expect(ids).not.toContain("s2e") // folded into s2a, not listed alone
  })

  test("title matches surface even when no message contains the words", () => {
    const result = search(engine, "anywhere", "", "Token统计")
    const hit = result.hits.find((h) => h.sessionId === "s2f")
    expect(hit).toBeDefined()
    expect(hit?.title).toBe("Token统计仪表盘")
  })

  test("directory scope filters by session directory", () => {
    const inside = search(engine, "dir", "/proj/a", "钱包退款")
    expect(inside.hits.length).toBeGreaterThan(0)
    const outside = search(engine, "dir", "/proj/other", "钱包退款")
    expect(outside.hits.length).toBe(0)
  })

  test("single CJK char matches through the unigram index", () => {
    const result = search(engine, "anywhere", "", "退")
    expect(result.hits.map((h) => h.sessionId)).toContain("s2a")
  })

  test("short ASCII term matches as a word prefix", () => {
    const result = search(engine, "anywhere", "", "he")
    expect(result.hits.map((h) => h.sessionId)).toContain("s2b")
  })

  test("quoted phrases match adjacency and -term excludes documents", () => {
    const phrase = search(engine, "anywhere", "", '"钱包退款"')
    expect(phrase.hits.map((h) => h.sessionId)).toContain("s2a")
    const excluded = search(engine, "anywhere", "", "hello -deploy")
    expect(excluded.hits.map((h) => h.sessionId)).not.toContain("s2b")
  })

  test("quoted CJK phrases and FTS keywords do not break the query", () => {
    expect(search(engine, "anywhere", "", '"钱包退款"').hits.map((h) => h.sessionId)).toContain("s2a")
    expect(search(engine, "anywhere", "", '"退款"').hits.map((h) => h.sessionId)).toContain("s2a")
    // Bare OR/AND/NOT* are FTS operators; they must be quoted, not thrown.
    for (const term of ["OR", "AND", "NOT"]) expect(search(engine, "anywhere", "", term).ok).toBe(true)
  })

  test("-term also excludes sessions matched only by title", () => {
    const excluded = search(engine, "anywhere", "", "Token统计 -仪表盘")
    expect(excluded.hits.map((h) => h.sessionId)).not.toContain("s2f")
  })

  test("OR groups union results across FTS paths", () => {
    const result = search(engine, "anywhere", "", "hello | 退款")
    const ids = result.hits.map((h) => h.sessionId)
    expect(ids).toContain("s2a")
    expect(ids).toContain("s2b")
    expect(result.metrics.groups).toBe(2)
    expect(result.metrics.path).toBe("mixed")
  })

  test("time filters narrow content and recent searches", () => {
    const future = new Date(now + 86_400_000).toISOString()
    expect(search(engine, "anywhere", "", `退款 after:${future}`).hits).toHaveLength(0)
    expect(search(engine, "anywhere", "", `after:${future}`).hits).toHaveLength(0)
    const past = new Date(now - 10 * HOUR).toISOString()
    expect(search(engine, "anywhere", "", `退款 before:${past}`).hits).toHaveLength(0)
    expect(search(engine, "anywhere", "", `退款 after:${past}`).hits.length).toBeGreaterThan(0)
    expect(search(engine, "anywhere", "", "@1d").hits.length).toBeGreaterThan(0)
  })

  test("tool calls are indexed as bounded digests", () => {
    const out = search(engine, "anywhere", "", "tooloutunique")
    expect(out.hits[0]?.sessionId).toBe("s2a")
    const cmd = search(engine, "anywhere", "", "toolcmdunique")
    expect(cmd.hits[0]?.sessionId).toBe("s2a")
  })

  test("the result limit is reported for the UI counter", () => {
    expect(search(engine, "anywhere", "", "退款").metrics.limit).toBe(100)
    expect(search(engine, "anywhere", "", "退款", 3).metrics.limit).toBe(3)
  })

  test("recent list excludes archived, v1 and folds subagent sessions", () => {
    const result = search(engine, "anywhere", "", "")
    const ids = result.hits.map((h) => h.sessionId)
    expect(ids).toContain("s2a")
    expect(ids).not.toContain("s2c")
    expect(ids).not.toContain("s2d")
    expect(ids).not.toContain("s2e")
    expect(new Set(ids).size).toBe(ids.length)
  })
})

describe("indexing edge cases", () => {
  test("a huge session is paged, not re-read in one blocking pass", () => {
    const dir = mkdtempSync(join(tmpdir(), "session-finder-page-"))
    const path = join(dir, "opencode.db")
    const db = new Database(path)
    createSchema(db)
    db.run(
      "INSERT INTO session_v2(id, project_id, parent_id, directory, title, version, time_created, time_updated, time_archived) VALUES ('paged','p',NULL,'/proj/paged','paged','2.4.3',?,?,NULL)",
      [now, now],
    )
    db.close()

    const previousCache = process.env.SESSION_FINDER_CACHE
    const previousBatch = process.env.SESSION_FINDER_SYNC_BATCH
    const previousBudget = process.env.SESSION_FINDER_SYNC_MS
    process.env.SESSION_FINDER_CACHE = join(dir, "cache")
    process.env.SESSION_FINDER_SYNC_BATCH = "50"
    process.env.SESSION_FINDER_SYNC_MS = "1"
    try {
      resetEngineCache()
      const paged = openEngine(path)
      buildAll(paged)

      // A brand-new session after seeding forces the changed-session path.
      const writer = new Database(path)
      writer.run(
        "INSERT INTO session_v2(id, project_id, parent_id, directory, title, version, time_created, time_updated, time_archived) VALUES ('huge','p',NULL,'/proj/paged','huge','2.4.3',?,?,NULL)",
        [now + 1000, now + 1000],
      )
      const insert = writer.prepare(
        "INSERT INTO session_message(id, session_id, type, seq, time_created, time_updated, data) VALUES (?, 'huge', 'user', ?, ?, ?, ?)",
      )
      for (let index = 0; index < 400; index++) {
        const stamp = now + 1000 + index
        insert.run(`h${index}`, index + 1, stamp, stamp, JSON.stringify({ text: `payload ${index} pagedunique` }))
      }
      writer.close()

      // One pass must stay inside the wall-clock budget instead of draining
      // all 400 rows (the old code re-read a whole session in one go).
      const startedAt = performance.now()
      const more = syncIndex(paged)
      expect(more).toBe(true)
      expect(performance.now() - startedAt).toBeLessThan(250)
      expect(syncSnapshot().messages).toBeLessThan(400)

      for (let guard = 0; more && guard < 400; guard++) syncIndex(paged)
      expect(search(paged, "anywhere", "", "pagedunique").hits[0]?.sessionId).toBe("huge")
      expect(engineStatus(paged).pending).toBe(false)
    } finally {
      resetEngineCache()
      if (previousCache === undefined) delete process.env.SESSION_FINDER_CACHE
      else process.env.SESSION_FINDER_CACHE = previousCache
      if (previousBatch === undefined) delete process.env.SESSION_FINDER_SYNC_BATCH
      else process.env.SESSION_FINDER_SYNC_BATCH = previousBatch
      if (previousBudget === undefined) delete process.env.SESSION_FINDER_SYNC_MS
      else process.env.SESSION_FINDER_SYNC_MS = previousBudget
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("emptied message text removes the old document", () => {
    const dir = mkdtempSync(join(tmpdir(), "session-finder-empty-"))
    const path = join(dir, "opencode.db")
    const db = new Database(path)
    createSchema(db)
    db.run(
      "INSERT INTO session_v2(id, project_id, parent_id, directory, title, version, time_created, time_updated, time_archived) VALUES ('empt','p',NULL,'/proj/e','empt','2.4.3',?,?,NULL)",
      [now, now],
    )
    db.run(
      "INSERT INTO session_message(id, session_id, type, seq, time_created, time_updated, data) VALUES ('e1','empt','user',1,?,?,?)",
      [now, now, JSON.stringify({ text: "vanishingword" })],
    )
    db.close()

    const previousCache = process.env.SESSION_FINDER_CACHE
    process.env.SESSION_FINDER_CACHE = join(dir, "cache")
    try {
      resetEngineCache()
      const emptied = openEngine(path)
      buildAll(emptied)
      expect(search(emptied, "anywhere", "", "vanishingword").hits).toHaveLength(1)

      const writer = new Database(path)
      writer.run("UPDATE session_message SET data = ?, time_updated = ? WHERE id = 'e1'", [
        JSON.stringify({ text: "" }),
        now + 60_000,
      ])
      writer.run("UPDATE session_v2 SET time_updated = ? WHERE id = 'empt'", [now + 60_000])
      writer.close()

      expect(search(emptied, "anywhere", "", "vanishingword").hits).toHaveLength(0)
    } finally {
      resetEngineCache()
      if (previousCache === undefined) delete process.env.SESSION_FINDER_CACHE
      else process.env.SESSION_FINDER_CACHE = previousCache
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("in-place title rename refreshes cached session metadata", () => {
    const dir = mkdtempSync(join(tmpdir(), "session-finder-rename-"))
    const path = join(dir, "opencode.db")
    const db = new Database(path)
    createSchema(db)
    db.run(
      "INSERT INTO session_v2(id, project_id, parent_id, directory, title, version, time_created, time_updated, time_archived) VALUES ('ren','p',NULL,'/proj/r','first name','2.4.3',?,?,NULL)",
      [now, now],
    )
    db.run(
      "INSERT INTO session_message(id, session_id, type, seq, time_created, time_updated, data) VALUES ('r1','ren','user',1,?,?,?)",
      [now, now, JSON.stringify({ text: "renameprobe" })],
    )
    db.close()

    const previousCache = process.env.SESSION_FINDER_CACHE
    process.env.SESSION_FINDER_CACHE = join(dir, "cache")
    try {
      resetEngineCache()
      const renamed = openEngine(path)
      buildAll(renamed)
      expect(search(renamed, "anywhere", "", "renameprobe").hits[0]?.title).toBe("first name")

      // COUNT and MAX(time_updated) stay identical; only the title changes.
      const writer = new Database(path)
      writer.exec("UPDATE session_v2 SET title = 'second name' WHERE id = 'ren'")
      writer.close()

      expect(search(renamed, "anywhere", "", "renameprobe").hits[0]?.title).toBe("second name")
    } finally {
      resetEngineCache()
      if (previousCache === undefined) delete process.env.SESSION_FINDER_CACHE
      else process.env.SESSION_FINDER_CACHE = previousCache
      rmSync(dir, { recursive: true, force: true })
    }
  })
  test("same-millisecond messages are not skipped at a batch boundary", () => {
    const dir = mkdtempSync(join(tmpdir(), "session-finder-tie-"))
    const path = join(dir, "opencode.db")
    const db = new Database(path)
    createSchema(db)
    db.run(
      "INSERT INTO session_v2(id, project_id, parent_id, directory, title, version, time_created, time_updated, time_archived) VALUES ('tie','p',NULL,'/proj/tie','tie','2.4.3',?,?,NULL)",
      [now, now],
    )
    const same = now - 1000
    ;["alphaunique", "betaunique", "gammaunique"].forEach((text, index) => {
      db.run(
        "INSERT INTO session_message(id, session_id, type, seq, time_created, time_updated, data) VALUES (?, 'tie', 'user', ?, ?, ?, ?)",
        [`t${index}`, index + 1, same, same, JSON.stringify({ text })],
      )
    })
    db.close()

    const previous = process.env.SESSION_FINDER_SYNC_BATCH
    const previousCache = process.env.SESSION_FINDER_CACHE
    process.env.SESSION_FINDER_SYNC_BATCH = "1"
    process.env.SESSION_FINDER_CACHE = join(dir, "cache")
    try {
      resetEngineCache()
      const small = openEngine(path)
      expect(buildAll(small).pending).toBe(false)
      for (const term of ["alphaunique", "betaunique", "gammaunique"]) {
        expect(search(small, "anywhere", "", term).hits[0]?.sessionId).toBe("tie")
      }
    } finally {
      resetEngineCache()
      if (previous === undefined) delete process.env.SESSION_FINDER_SYNC_BATCH
      else process.env.SESSION_FINDER_SYNC_BATCH = previous
      if (previousCache === undefined) delete process.env.SESSION_FINDER_CACHE
      else process.env.SESSION_FINDER_CACHE = previousCache
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("long documents are chunked and stale chunks are removed", () => {
    const dir = mkdtempSync(join(tmpdir(), "session-finder-chunk-"))
    const path = join(dir, "opencode.db")
    const db = new Database(path)
    createSchema(db)
    db.run(
      "INSERT INTO session_v2(id, project_id, parent_id, directory, title, version, time_created, time_updated, time_archived) VALUES ('chunky','p',NULL,'/proj/chunk','chunky','2.4.3',?,?,NULL)",
      [now, now],
    )
    const body = "start " + "x".repeat(300) + " tailunique"
    db.run(
      "INSERT INTO session_message(id, session_id, type, seq, time_created, time_updated, data) VALUES ('long','chunky','user',1,?,?,?)",
      [now, now, JSON.stringify({ text: body })],
    )
    db.close()

    const previous = process.env.SESSION_FINDER_DOC_CHARS
    const previousCache = process.env.SESSION_FINDER_CACHE
    process.env.SESSION_FINDER_DOC_CHARS = "64"
    process.env.SESSION_FINDER_CACHE = join(dir, "cache")
    try {
      resetEngineCache()
      const chunked = openEngine(path)
      buildAll(chunked)
      expect(search(chunked, "anywhere", "", "tailunique").hits[0]?.sessionId).toBe("chunky")
      expect(search(chunked, "anywhere", "", "start").hits[0]?.sessionId).toBe("chunky")

      const writer = new Database(path)
      writer.run("UPDATE session_message SET data = ?, time_updated = ? WHERE id = 'long'", [
        JSON.stringify({ text: "start only" }),
        now + 60_000,
      ])
      writer.run("UPDATE session_v2 SET time_updated = ? WHERE id = 'chunky'", [now + 60_000])
      writer.close()

      expect(search(chunked, "anywhere", "", "tailunique").hits).toHaveLength(0)
      expect(search(chunked, "anywhere", "", "start only").hits[0]?.sessionId).toBe("chunky")
    } finally {
      resetEngineCache()
      if (previous === undefined) delete process.env.SESSION_FINDER_DOC_CHARS
      else process.env.SESSION_FINDER_DOC_CHARS = previous
      if (previousCache === undefined) delete process.env.SESSION_FINDER_CACHE
      else process.env.SESSION_FINDER_CACHE = previousCache
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

  test("a message edited after seeding but before the part drain is replayed", () => {
    const dir = mkdtempSync(join(tmpdir(), "session-finder-seed-edit-"))
    const path = join(dir, "opencode.db")
    const db = new Database(path)
    createSchema(db)
    const base = now - 60_000
    db.run(
      "INSERT INTO session_v2(id, project_id, parent_id, directory, title, version, time_created, time_updated, time_archived) VALUES ('seededit','p',NULL,'/proj/seed','seed edit','2.4.3',?,?,NULL)",
      [base, base],
    )
    db.run(
      "INSERT INTO session_message(id, session_id, type, seq, time_created, time_updated, data) VALUES ('seedmsg','seededit','user',1,?,?,?)",
      [base, base, JSON.stringify({ text: "seedoldtoken" })],
    )
    db.close()

    const previousCache = process.env.SESSION_FINDER_CACHE
    process.env.SESSION_FINDER_CACHE = join(dir, "cache")
    try {
      resetEngineCache()
      const seeded = openEngine(path)
      buildAll(seeded)
      expect(search(seeded, "dir", "/proj/seed", "seedoldtoken").hits.length).toBe(1)

      // Rewind to the exact state seedSessions() leaves behind: the session is
      // seeded but its per-session replay has not run yet.
      const side = new Database(sidecarPath())
      side.run(
        "UPDATE sess_wm SET time_updated = 0, stage = 'part', msg_t = ?, msg_id = '', part_t = 0, part_mid = '', part_ord = -1 WHERE session_id = 'seededit'",
        [base],
      )
      side.close()

      // A live reply updates the same row in place: time_created stays, the
      // text and time_updated move. Nothing in the global time_created scan
      // ever sees this row again.
      const editedAt = base + 1000
      const writer = new Database(path)
      writer.run("UPDATE session_message SET data = ?, time_updated = ? WHERE id = 'seedmsg'", [
        JSON.stringify({ text: "seednewtoken" }),
        editedAt,
      ])
      writer.run("UPDATE session_v2 SET time_updated = ? WHERE id = 'seededit'", [editedAt])
      writer.close()

      for (let round = 0; round < 20; round++) if (!syncIndex(seeded)) break
      expect(search(seeded, "dir", "/proj/seed", "seednewtoken").hits.length).toBe(1)
      expect(search(seeded, "dir", "/proj/seed", "seedoldtoken").hits.length).toBe(0)
    } finally {
      resetEngineCache()
      process.env.SESSION_FINDER_CACHE = previousCache
      rmSync(dir, { recursive: true, force: true })
    }
  })

describe("0.5.4 hardening", () => {
  function addSession(
    db: Database,
    id: string,
    opts: { parent?: string | null; version?: string; title?: string; time?: number; directory?: string } = {},
  ) {
    const time = opts.time ?? now
    db.run(
      "INSERT INTO session_v2(id, project_id, parent_id, directory, title, version, time_created, time_updated, time_archived) VALUES (?, 'p', ?, ?, ?, ?, ?, ?, NULL)",
      [id, opts.parent ?? null, opts.directory ?? "/proj/hard", opts.title ?? id, opts.version ?? "2.4.3", time, time],
    )
  }
  function addMessage(db: Database, id: string, sessionID: string, text: string, time = now, seq = 1) {
    db.run(
      "INSERT INTO session_message(id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, 'user', ?, ?, ?, ?)",
      [id, sessionID, seq, time, time, JSON.stringify({ text })],
    )
  }
  function addPart(db: Database, messageID: string, ordinal: number, sessionID: string, text: string, time = now) {
    db.run(
      "INSERT INTO session_part(message_id, ordinal, session_id, type, time_created, time_updated, data) VALUES (?, ?, ?, 'text', ?, ?, ?)",
      [messageID, ordinal, sessionID, time, time, JSON.stringify({ text })],
    )
  }
  function isolated(seed: (db: Database) => void) {
    const dir = mkdtempSync(join(tmpdir(), "session-finder-054-"))
    const path = join(dir, "opencode.db")
    const db = new Database(path)
    createSchema(db)
    seed(db)
    db.close()
    return { dir, path }
  }
  function run<T>(
    dir: string,
    env: { batch?: string; budget?: string },
    fn: (engine: ReturnType<typeof openEngine>, path: string) => T,
  ): T {
    const previous = {
      cache: process.env.SESSION_FINDER_CACHE,
      batch: process.env.SESSION_FINDER_SYNC_BATCH,
      budget: process.env.SESSION_FINDER_SYNC_MS,
    }
    process.env.SESSION_FINDER_CACHE = join(dir, "cache")
    if (env.batch === undefined) delete process.env.SESSION_FINDER_SYNC_BATCH
    else process.env.SESSION_FINDER_SYNC_BATCH = env.batch
    if (env.budget === undefined) delete process.env.SESSION_FINDER_SYNC_MS
    else process.env.SESSION_FINDER_SYNC_MS = env.budget
    resetEngineCache()
    try {
      const path = join(dir, "opencode.db")
      return fn(openEngine(path), path)
    } finally {
      resetEngineCache()
      if (previous.cache === undefined) delete process.env.SESSION_FINDER_CACHE
      else process.env.SESSION_FINDER_CACHE = previous.cache
      if (previous.batch === undefined) delete process.env.SESSION_FINDER_SYNC_BATCH
      else process.env.SESSION_FINDER_SYNC_BATCH = previous.batch
      if (previous.budget === undefined) delete process.env.SESSION_FINDER_SYNC_MS
      else process.env.SESSION_FINDER_SYNC_MS = previous.budget
      rmSync(dir, { recursive: true, force: true })
    }
  }

  test("v1 text parts do not block seeding or leave pending work", () => {
    const { dir } = isolated((db) => {
      addSession(db, "v2")
      addSession(db, "v1", { version: "1.19.0" })
      addMessage(db, "m1", "v2", "hello v2")
      addPart(db, "pm", 0, "v1", "legacy part")
    })
    run(dir, {}, (engine) => {
      const status = buildAll(engine)
      expect(status.ok).toBe(true)
      expect(status.pending).toBe(false)
      expect(engineStatus(engine).pending).toBe(false)
      expect(syncIndex(engine)).toBe(false)
      expect(search(engine, "anywhere", "", "hello").hits[0]?.sessionId).toBe("v2")
      expect(search(engine, "anywhere", "", "legacy").hits).toHaveLength(0)
    })
  })

  test("an in-place part update during the cold scan is replayed before seeding", () => {
    const { dir, path } = isolated((db) => {
      addSession(db, "s")
      for (let index = 0; index < 40; index++) addPart(db, `m${index}`, 0, "s", `old${index}`, now + index)
    })
    run(dir, { batch: "1", budget: "1" }, (engine) => {
      for (let index = 0; index < 3; index++) syncIndex(engine)
      expect(syncSnapshot().seeded).toBe(false)
      const writer = new Database(path)
      writer.run("UPDATE session_part SET data = ?, time_updated = ? WHERE rowid = 1", [
        JSON.stringify({ text: "newzero" }),
        now + 5000,
      ])
      writer.run("UPDATE session_v2 SET time_updated = ? WHERE id = 's'", [now + 5000])
      writer.close()
      for (let guard = 0; guard < 200; guard++) if (!syncIndex(engine)) break
      expect(syncSnapshot().pending).toBe(false)
      expect(search(engine, "anywhere", "", "newzero").hits[0]?.sessionId).toBe("s")
      expect(search(engine, "anywhere", "", "old0").hits).toHaveLength(0)
    })
  })

  test("malformed JSON in a part does not poison the engine", () => {
    const { dir, path } = isolated((db) => {
      addSession(db, "s")
      addMessage(db, "m1", "s", "hello world")
    })
    run(dir, {}, (engine) => {
      expect(buildAll(engine).pending).toBe(false)
      const writer = new Database(path)
      writer.run(
        "INSERT INTO session_part(message_id, ordinal, session_id, type, time_created, time_updated, data) VALUES ('bad', 0, 's', 'text', ?, ?, 'BROKEN')",
        [now + 1000, now + 1000],
      )
      writer.run("UPDATE session_v2 SET time_updated = ? WHERE id = 's'", [now + 1000])
      writer.close()
      const result = search(engine, "anywhere", "", "hello")
      expect(result.ok).toBe(true)
      expect(result.hits[0]?.sessionId).toBe("s")
      expect(engine.error).toBeUndefined()
      expect(engineStatus(engine).ok).toBe(true)

      const later = new Database(path)
      later.run(
        "INSERT INTO session_part(message_id, ordinal, session_id, type, time_created, time_updated, data) VALUES ('good', 0, 's', 'text', ?, ?, ?)",
        [now + 2000, now + 2000, JSON.stringify({ text: "recovered text" })],
      )
      later.run("UPDATE session_v2 SET time_updated = ? WHERE id = 's'", [now + 2000])
      later.close()
      expect(search(engine, "anywhere", "", "recovered").hits[0]?.sessionId).toBe("s")
    })
  })

  test("NUL and lone surrogates in a query are sanitized", () => {
    const { dir } = isolated((db) => {
      addSession(db, "s")
      addMessage(db, "m1", "s", "请排查钱包退款失败")
    })
    run(dir, {}, (engine) => {
      buildAll(engine)
      expect(search(engine, "anywhere", "", "退\u0000款").hits[0]?.sessionId).toBe("s")
      expect(search(engine, "anywhere", "", "a\u0000b").ok).toBe(true)
      expect(search(engine, "anywhere", "", "\uD800").ok).toBe(true)
    })
  })

  test("attach supports paths containing ? or #", () => {
    for (const marker of ["?", "#"]) {
      const root = mkdtempSync(join(tmpdir(), "session-finder-path-"))
      const sub = join(root, `a${marker}b`)
      mkdirSync(sub, { recursive: true })
      const path = join(sub, "opencode.db")
      const db = new Database(path)
      createSchema(db)
      addSession(db, "s")
      addMessage(db, "m1", "s", "pathprobe")
      db.close()
      const previous = process.env.SESSION_FINDER_CACHE
      process.env.SESSION_FINDER_CACHE = join(root, "cache")
      try {
        resetEngineCache()
        const engine = openEngine(path)
        expect(engine.error).toBeUndefined()
        expect(buildAll(engine).ok).toBe(true)
        expect(search(engine, "anywhere", "", "pathprobe").hits[0]?.sessionId).toBe("s")
      } finally {
        resetEngineCache()
        if (previous === undefined) delete process.env.SESSION_FINDER_CACHE
        else process.env.SESSION_FINDER_CACHE = previous
        rmSync(root, { recursive: true, force: true })
      }
    }
  })

  test("quoted short ASCII is an exact token, not a prefix", () => {
    const { dir } = isolated((db) => {
      addSession(db, "sab", { title: "short" })
      addSession(db, "sabc", { title: "long" })
      addMessage(db, "mab", "sab", "ab")
      addMessage(db, "mabc", "sabc", "abc")
    })
    run(dir, {}, (engine) => {
      buildAll(engine)
      expect(search(engine, "anywhere", "", '"ab"').hits.map((hit) => hit.sessionId)).toEqual(["sab"])
      expect(search(engine, "anywhere", "", "ab").hits.map((hit) => hit.sessionId).sort()).toEqual(["sab", "sabc"])
    })
  })

  test("recent list pages past many subagent sessions instead of underfilling", () => {
    const { dir } = isolated((db) => {
      addSession(db, "root", { time: now - 10 * HOUR })
      for (let index = 0; index < 150; index++) addSession(db, `child-${index}`, { parent: "root", time: now + index })
      for (let index = 0; index < 20; index++) addSession(db, `peer-${index}`, { time: now - 20 * HOUR - index })
    })
    run(dir, {}, (engine) => {
      const result = search(engine, "anywhere", "", "", 10)
      expect(result.hits).toHaveLength(10)
      expect(new Set(result.hits.map((hit) => hit.sessionId)).size).toBe(10)
      expect(result.hits[0]?.sessionId).toBe("root")
    })
  })

  test("long documents still produce a snippet around the match", () => {
    const { dir } = isolated((db) => {
      addSession(db, "s")
      addMessage(db, "m1", "s", `${"x".repeat(40_000)} needleterm ${"y".repeat(40_000)}`)
    })
    run(dir, {}, (engine) => {
      buildAll(engine)
      const hit = search(engine, "anywhere", "", "needleterm").hits[0]
      expect(hit?.sessionId).toBe("s")
      expect(hit?.snippet).toContain("needleterm")
      expect(hit?.snippet.length).toBeLessThanOrEqual(140)
    })
  })

  test("agent output sanitizes newlines in titles and directories", () => {
    const text = formatHitsForAgent(
      [
        {
          sessionId: "s",
          title: "evil\n2. fake",
          directory: "/p\n/x",
          timeUpdated: now,
          msgCount: 1,
          promptHits: 1,
          replyHits: 0,
          subSessions: 0,
          snippet: "line1\nline2",
          score: 1,
        },
      ],
      false,
    )
    expect(text).toContain("1. evil 2. fake")
    expect(text).toContain("directory: /p /x")
    expect(text).toContain("snippet: line1 line2")
    expect(text).not.toContain("\n2. fake")
  })

  test("a busy sidecar reports pending work instead of looking drained", () => {
    const { dir, path } = isolated((db) => {
      addSession(db, "s")
      addMessage(db, "m1", "s", "first text")
    })
    run(dir, {}, (engine) => {
      expect(buildAll(engine).pending).toBe(false)
      const writer = new Database(path)
      writer.run(
        "INSERT INTO session_message(id, session_id, type, seq, time_created, time_updated, data) VALUES ('m2', 's', 'user', 2, ?, ?, ?)",
        [now + 1000, now + 1000, JSON.stringify({ text: "secondunique" })],
      )
      writer.run("UPDATE session_v2 SET time_updated = ? WHERE id = 's'", [now + 1000])
      writer.close()
      const blocker = new Database(sidecarPath())
      blocker.run("BEGIN IMMEDIATE")
      try {
        expect(syncIndex(engine)).toBe(true)
        expect(syncSnapshot().busy).toBe(true)
      } finally {
        blocker.run("ROLLBACK")
        blocker.close()
      }
      for (let guard = 0; guard < 10 && syncIndex(engine); guard++) {}
      expect(engineStatus(engine).pending).toBe(false)
      expect(search(engine, "anywhere", "", "secondunique").hits[0]?.sessionId).toBe("s")
    })
  })
})

describe("0.6.1 hardening", () => {
  test("tool digests drop edited file content and read output", () => {
    const dir = mkdtempSync(join(tmpdir(), "session-finder-tool-privacy-"))
    const path = join(dir, "opencode.db")
    const db = new Database(path)
    createSchema(db)
    db.run(
      "INSERT INTO session_v2(id, project_id, parent_id, directory, title, version, time_created, time_updated, time_archived) VALUES ('privacy','p',NULL,'/proj/privacy','privacy','2.4.3',?,?,NULL)",
      [now, now],
    )
    db.run(
      "INSERT INTO session_message(id, session_id, type, seq, time_created, time_updated, data) VALUES ('pm1','privacy','user',1,?,?,?)",
      [now, now, JSON.stringify({ text: "privacy probe" })],
    )
    const part = db.prepare(
      "INSERT INTO session_part(message_id, ordinal, session_id, type, time_created, time_updated, data) VALUES ('pm1', ?, 'privacy', 'tool', ?, ?, ?)",
    )
    part.run(
      1,
      now,
      now,
      JSON.stringify({
        type: "tool",
        name: "edit",
        state: {
          status: "completed",
          input: { path: "/proj/privacy/x.ts", oldString: "OLDSECRETLINE", newString: "NEWSECRETLINE" },
          content: [{ type: "text", text: "edited" }],
          // A failed edit returns a diff in `error`; it must not be indexed.
          error: "-OLDSECRETLINE +NEWSECRETLINE",
        },
      }),
    )
    part.run(
      2,
      now,
      now,
      JSON.stringify({
        type: "tool",
        name: "read",
        state: {
          status: "completed",
          input: { path: "/proj/privacy/y.ts" },
          content: [{ type: "text", text: "READFILECONTENTLINE" }],
        },
      }),
    )
    db.close()

    const previousCache = process.env.SESSION_FINDER_CACHE
    process.env.SESSION_FINDER_CACHE = join(dir, "cache")
    try {
      resetEngineCache()
      const engine = openEngine(path)
      buildAll(engine)
      const texts = engine.db.prepare("SELECT text FROM docs WHERE kind = 'tool'").all() as Array<{ text: string }>
      const joined = texts.map((row) => row.text).join("\n")
      expect(joined).toContain("tool edit")
      expect(joined).toContain("/proj/privacy/x.ts")
      expect(joined).not.toContain("OLDSECRETLINE")
      expect(joined).not.toContain("NEWSECRETLINE")
      expect(joined).not.toContain("READFILECONTENTLINE")
    } finally {
      resetEngineCache()
      process.env.SESSION_FINDER_CACHE = previousCache
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("prune also clears cursors of sessions that never produced docs", () => {
    const dir = mkdtempSync(join(tmpdir(), "session-finder-prune-ghost-"))
    const path = join(dir, "opencode.db")
    const db = new Database(path)
    createSchema(db)
    db.run(
      "INSERT INTO session_v2(id, project_id, parent_id, directory, title, version, time_created, time_updated, time_archived) VALUES ('ghost','p',NULL,'/proj/ghost','ghost','2.4.3',?,?,NULL)",
      [now, now],
    )
    db.close()

    const previousCache = process.env.SESSION_FINDER_CACHE
    process.env.SESSION_FINDER_CACHE = join(dir, "cache")
    try {
      resetEngineCache()
      const engine = openEngine(path)
      buildAll(engine)
      const before = engine.db.prepare("SELECT COUNT(*) AS c FROM sess_wm WHERE session_id = 'ghost'").get() as { c: number }
      expect(before.c).toBe(1)

      const writer = new Database(path)
      writer.run("DELETE FROM session_v2 WHERE id = 'ghost'")
      writer.close()

      expect(pruneIndex(engine).removed).toBeGreaterThanOrEqual(1)
      const after = engine.db.prepare("SELECT COUNT(*) AS c FROM sess_wm WHERE session_id = 'ghost'").get() as { c: number }
      expect(after.c).toBe(0)
    } finally {
      resetEngineCache()
      process.env.SESSION_FINDER_CACHE = previousCache
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("invalid calendar filters are dropped instead of rolling over", () => {
    expect(tokenize("after:2026-13", now).after).toBeUndefined()
    expect(tokenize("before:2026-02-31", now).before).toBeUndefined()
    expect(tokenize("after:2026-02", now).after).toBe(new Date(2026, 1, 1).getTime())
    expect(tokenize("before:2026-02-28", now).before).toBe(new Date(2026, 2, 1).getTime() - 1)
  })

  test("a title-only hit is labelled instead of reporting zero hits", () => {
    const text = formatHitsForAgent(
      [
        {
          sessionId: "s",
          title: "renamed session",
          directory: "/proj/a",
          timeUpdated: now,
          msgCount: 0,
          promptHits: 0,
          replyHits: 0,
          subSessions: 0,
          snippet: "",
          score: 0.1,
        },
      ],
      false,
    )
    expect(text).toContain("title match")
    expect(text).not.toContain("0 hits")
  })
})

describe("prune", () => {
  test("drops docs of deleted sessions", () => {
    const db = new Database(dbPath)
    db.run("DELETE FROM session_message WHERE session_id = 's2b'")
    db.run("DELETE FROM session_v2 WHERE id = 's2b'")
    db.close()
    resetEngineCache()
    const fresh = openEngine(dbPath)
    const before = engineStatus(fresh).indexedMessages
    const { removed } = pruneIndex(fresh)
    expect(removed).toBe(1)
    expect(engineStatus(fresh).indexedMessages).toBeLessThan(before)
    expect((fresh.db.prepare("SELECT COUNT(*) AS c FROM sess_wm WHERE session_id = 's2b'").get() as { c: number }).c).toBe(
      0,
    )
    const result = search(fresh, "anywhere", "", "hello world deploy")
    expect(result.hits.find((h) => h.sessionId === "s2b")).toBeUndefined()
  })
})

describe("text helpers", () => {
  test("messageText extracts the searchable part per row type", () => {
    expect(messageText("user", JSON.stringify({ text: "  hi  " }))).toBe("hi")
    expect(messageText("compaction", JSON.stringify({ summary: "obj" }))).toBe("obj")
    expect(
      messageText(
        "assistant",
        JSON.stringify({
          content: [
            { type: "reasoning", text: "skip" },
            { type: "text", text: "one" },
            { type: "text", text: "two" },
          ],
        }),
      ),
    ).toBe("one\n\ntwo")
    expect(messageText("assistant", JSON.stringify({ content: [] }))).toBe("")
    expect(messageText("user", "not json")).toBe("")
    expect(messageText("system", JSON.stringify({ text: "skip" }))).toBe("")
  })

  test("tokenize splits trigram, unigram and exclusions", () => {
    expect(tokenize("会话搜索 rate")).toEqual({
      groups: [{ trigram: ["会话搜索", "rate"], unigram: [] }],
      exclude: [],
    })
    expect(tokenize("插件 失败 a")).toEqual({
      groups: [
        {
          trigram: [],
          unigram: [
            { text: "插件", phrase: false },
            { text: "失败", phrase: false },
            { text: "a", phrase: false },
          ],
        },
      ],
      exclude: [],
    })
    expect(tokenize("  ")).toEqual({ groups: [], exclude: [] })
    expect(tokenize('"钱包 退款" -归档')).toEqual({
      groups: [{ trigram: [], unigram: [{ text: "钱包 退款", phrase: true }] }],
      exclude: ["归档"],
    })
  })

  test("tokenize splits OR groups and extracts time filters", () => {
    const parsed = tokenize("退款 | refund @7d", now)
    expect(parsed.groups).toEqual([
      { trigram: [], unigram: [{ text: "退款", phrase: false }] },
      { trigram: ["refund"], unigram: [] },
    ])
    expect(parsed.after).toBe(now - 7 * 86_400_000)
    expect(tokenize("a | b", now).groups).toHaveLength(2)
    // Quoted pipes stay literal; empty groups collapse.
    expect(tokenize('"a | b"', now).groups).toEqual([
      { trigram: [], unigram: [{ text: "a | b", phrase: true }] },
    ])
    expect(tokenize("a |  |", now).groups).toHaveLength(1)

    const bounded = tokenize("after:2026-11 before:2026-12-01", now)
    expect(bounded.groups).toHaveLength(0)
    expect(bounded.after).toBe(new Date(2026, 10, 1, 0, 0, 0, 0).getTime())
    expect(bounded.before).toBe(new Date(2026, 11, 2, 0, 0, 0, 0).getTime() - 1)
    // ISO timestamps pass through Date.parse.
    const iso = "2026-12-01T10:00:00.000Z"
    expect(tokenize(`after:${iso}`, now).after).toBe(Date.parse(iso))
    // Unparseable values are dropped, not searched as literal text.
    expect(tokenize("after:garbage", now).groups).toHaveLength(0)
    expect(tokenize("after:garbage", now).after).toBeUndefined()
  })

  test("highlightTerms flattens every OR group", () => {
    expect(highlightTerms(tokenize('"钱包 退款" | he'))).toEqual(["钱包 退款", "he"])
    expect(highlightTerms(tokenize("@7d"))).toEqual([])
  })

  test("displayWidth counts CJK as two columns", () => {
    expect(displayWidth("中文")).toBe(4)
    expect(displayWidth("ab")).toBe(2)
    expect(displayWidth("中a")).toBe(3)
    expect(displayWidth("")).toBe(0)
  })

  test("relativeAge buckets by size", () => {
    const base = 1_700_000_000_000
    expect(relativeAge(base, base)).toBe("now")
    expect(relativeAge(base - 5 * 60_000, base)).toBe("5m")
    expect(relativeAge(base - 3 * 3_600_000, base)).toBe("3h")
    expect(relativeAge(base - 2 * 86_400_000, base)).toBe("2d")
    expect(relativeAge(base - 35 * 86_400_000, base)).toBe("1mo")
    expect(relativeAge(base - 400 * 86_400_000, base)).toBe("1y")
  })

  test("spacedCjk pads wide chars and keeps ideographic spaces", () => {
    expect(spacedCjk("钱包退款")).toBe("钱 包 退 款")
    expect(spacedCjk("hello world")).toBe("hello world")
    expect(spacedCjk("中a　b🙂")).toBe("中 a 　 b 🙂")
  })

  test("truncateCols cuts by display width and keeps the ellipsis", () => {
    expect(truncateCols("abc", 10)).toBe("abc")
    const cut = truncateCols("钱包退款流程测试", 7)
    expect(displayWidth(cut)).toBeLessThanOrEqual(7)
    expect(cut.endsWith("…")).toBe(true)
  })

  test("snippetRuns keeps the match visible within a narrow CJK line", () => {
    const text = "前缀".repeat(40) + "关键词" + "后缀".repeat(40)
    const runs = snippetRuns(text, ["关键词"], 12)
    expect(runs.filter((run) => run.match)).toEqual([{ text: "关键词", match: true }])
    expect(displayWidth(runs.map((run) => run.text).join(""))).toBeLessThanOrEqual(12)
    expect(runs.at(-1)?.text.endsWith("…")).toBe(true)
  })

  test("snippetRuns marks one case-insensitive occurrence, preserving the original text", () => {
    expect(snippetRuns("支持 DANA，也支持 Dana。", ["dana"], 40)).toEqual([
      { text: "支持 ", match: false },
      { text: "DANA", match: true },
      { text: "，也支持 Dana。", match: false },
    ])
  })

  test("snippetRuns picks the longest term at the first match, treating punctuation literally", () => {
    const runs = snippetRuns("🙂 A+ 钱包退款流程与退款失败", ["退款", "退款流程", "失败"], 40)
    expect(runs.filter((run) => run.match).map((run) => run.text)).toEqual(["退款流程"])
    expect(snippetRuns("A 和 A+", ["A+"], 20).filter((run) => run.match).map((run) => run.text)).toEqual(["A+"])
  })
})
describe("agent formatting", () => {
  test("formatHitsForAgent lists title, session id, directory and snippet", () => {
    const text = formatHitsForAgent(
      [
        {
          sessionId: "s2a",
          title: "钱包退款流程",
          directory: "/proj/a",
          timeUpdated: now,
          msgCount: 2,
          promptHits: 1,
          replyHits: 1,
          subSessions: 0,
          snippet: "退款失败是因为风控拦截",
          score: 0.5,
        },
      ],
      false,
    )
    expect(text).toContain("钱包退款流程")
    expect(text).toContain("session: s2a")
    expect(text).toContain("directory: /proj/a")
    expect(text).toContain("snippet: 退款失败")
    expect(formatHitsForAgent([], true)).toContain("catching up")
    expect(formatHitsForAgent([], false)).toBe("(no matching sessions)")
  })
})

describe("log redaction", () => {
  test("queryFields drops content when SESSION_FINDER_LOG_QUERY=0", () => {
    const previous = process.env.SESSION_FINDER_LOG_QUERY
    process.env.SESSION_FINDER_LOG_QUERY = "0"
    try {
      expect(queryFields("钱包退款")).toEqual({ qLen: 4 })
    } finally {
      if (previous === undefined) delete process.env.SESSION_FINDER_LOG_QUERY
      else process.env.SESSION_FINDER_LOG_QUERY = previous
    }
    expect(queryFields("ab")).toEqual({ q: "ab", qLen: 2 })
  })
})

describe("usage log", () => {
  test("logEvent appends JSONL into the cache dir", () => {
    logEvent("test_event", { a: 1, note: "hello" })
    const lines = readLogTail(5)
    expect(lines.length).toBeGreaterThan(0)
    const last = JSON.parse(lines[lines.length - 1]) as { event: string; a: number }
    expect(last.event).toBe("test_event")
    expect(last.a).toBe(1)
  })

  test("an existing custom log directory keeps its permissions", () => {
    const dir = mkdtempSync(join(tmpdir(), "session-finder-logdir-"))
    chmodSync(dir, 0o755)
    const previous = process.env.SESSION_FINDER_LOG_DIR
    process.env.SESSION_FINDER_LOG_DIR = dir
    try {
      logEvent("chmod_probe")
      expect(statSync(dir).mode & 0o777).toBe(0o755)
      expect(statSync(join(dir, "logs.jsonl")).mode & 0o777).toBe(0o600)
    } finally {
      if (previous === undefined) delete process.env.SESSION_FINDER_LOG_DIR
      else process.env.SESSION_FINDER_LOG_DIR = previous
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
