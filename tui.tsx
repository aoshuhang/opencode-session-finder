/** @jsxImportSource @opentui/solid */
import { Plugin } from "@opencode/plugin/tui"
import { MouseButton, RGBA, type InputRenderable, type ScrollBoxRenderable } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { batch, createMemo, createSignal, Index, onCleanup, onMount, Show } from "solid-js"
import {
  openEngine,
  search,
  engineInfo,
  highlightTerms,
  rootSession,
  sidecarPath,
  syncSnapshot,
  tokenize,
  type Hit,
  type Scope,
} from "./engine.ts"
import { logContentEnabled, logEvent, logPath, memFields, queryFields } from "./log.ts"
import { displayWidth, relativeAge, snippetRuns, truncateCols } from "./layout.ts"

type Context = Plugin.Definition extends { setup: (c: infer C) => unknown } ? C : never
type FinderInput = { scope: Scope; query: string; cwd: string; current?: string; openedAt: number; rid: string }

const DIALOG_WIDTH = 88 // Host's large dialog, also used by /sessions.
const INSET = 4
const SNIPPET_INSET = 2
const SEARCH_DELAY = 200
const INDEX_RETRY_DELAY = 1000

const scopeKey = "session-finder.dialog.scope"
const tabKey = "session-finder.dialog.tab"
const copyKey = "session-finder.dialog.copy"
const oneLine = (text: string) => text.replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, " ").trim()
const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error)

function shellQuote(value: string): string {
  // Windows paths cannot contain a double quote, so one pair works for both
  // cmd.exe and PowerShell. POSIX keeps the '"'"' escape dance.
  if (process.platform === "win32") return `"${value}"`
  return `'${value.replace(/'/g, `'"'"'`)}'`
}

async function copyResume(context: Context, hit: Hit, rid?: string) {
  const command = `cd ${shellQuote(hit.directory)} && opencode --session ${shellQuote(hit.sessionId)}`
  const commands = process.platform === "darwin"
    ? [["pbcopy"]]
    : process.platform === "win32"
      ? [["clip"]]
      : [["wl-copy"], ["xclip", "-selection", "clipboard"], ["xsel", "--clipboard", "--input"]]
  let copied = false
  for (const cmd of commands) {
    try {
      const proc = Bun.spawn({ cmd, stdin: new Blob([command]), stdout: "ignore", stderr: "ignore" })
      if ((await proc.exited) === 0) {
        copied = true
        break
      }
    } catch {
      // Clipboard helper not installed; try the next one.
    }
  }
  logEvent("open", { rid, action: "copy", id: hit.sessionId, dir: hit.directory, ok: copied })
  context.ui.toast.show(copied
    ? { variant: "success", message: "Resume command copied" }
    : { variant: "warning", title: "Clipboard unavailable", message: command, duration: 8000 })
}

const BUILDER_LOCK_MS = 3_600_000

function builderLockPath(): string {
  // Same cache dir as index.db, so every opencode window sees one lock.
  return join(dirname(sidecarPath()), "builder.lock")
}

/** A lock is live only while its pid exists and it is not implausibly old. */
function builderLocked(): boolean {
  try {
    const path = builderLockPath()
    const pid = Number(readFileSync(path, "utf8").trim())
    if (!Number.isInteger(pid) || pid <= 0) return false
    if (Date.now() - statSync(path).mtimeMs > BUILDER_LOCK_MS) return false
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  } catch {
    return false
  }
}

/** Atomically claim the builder slot; take over only a clearly stale lock. */
function claimBuilderLock(): boolean {
  const path = builderLockPath()
  try {
    writeFileSync(path, String(process.pid), { flag: "wx", mode: 0o600 })
    return true
  } catch {
    if (builderLocked()) return false
    try {
      unlinkSync(path)
      writeFileSync(path, String(process.pid), { flag: "wx", mode: 0o600 })
      return true
    } catch {
      return false
    }
  }
}

function releaseBuilderLock(pid: number): void {
  try {
    const path = builderLockPath()
    if (readFileSync(path, "utf8").trim() === String(pid)) unlinkSync(path)
  } catch {
    /* lock already gone or replaced by another window */
  }
}

function maybeSpawnBuilder(rid: string): boolean {
  try {
    const bun = Bun.which("bun")
    if (!bun || !import.meta.dir) {
      logEvent("error", { rid, where: "builder_spawn", message: "bun or plugin dir missing" })
      return false
    }
    if (!claimBuilderLock()) return false
    const started = Date.now()
    const proc = Bun.spawn({
      cmd: [bun, `${import.meta.dir}/build.mts`, "build"],
      stdout: "ignore",
      stderr: "ignore",
    })
    // Record the child pid so other windows keep the lock while it runs.
    try {
      writeFileSync(builderLockPath(), String(proc.pid), { mode: 0o600 })
    } catch {
      /* the parent-pid lock still blocks others */
    }
    proc.exited
      .then((code) => {
        logEvent("builder_exit", { rid, pid: proc.pid, code, ms: Date.now() - started })
        releaseBuilderLock(proc.pid)
      })
      .catch((error) => {
        logEvent("error", { rid, where: "builder_exit", message: errorMessage(error) })
        releaseBuilderLock(proc.pid)
      })
    proc.unref()
    return true
  } catch (error) {
    releaseBuilderLock(process.pid)
    logEvent("error", { rid, where: "builder_spawn", message: errorMessage(error) })
    return false // Bounded incremental indexing continues in search().
  }
}

function compactPath(path: string, columns: number) {
  const clean = oneLine(path)
  if (displayWidth(clean) <= columns) return clean
  const tail = truncateCols(Array.from(clean).reverse().join(""), columns)
  return Array.from(tail).reverse().join("")
}

function tint(base: RGBA, ink: RGBA, amount: number) {
  return RGBA.fromValues(
    base.r + (ink.r - base.r) * amount,
    base.g + (ink.g - base.g) * amount,
    base.b + (ink.b - base.b) * amount,
  )
}

function FinderDialog(props: { context: Context; input: FinderInput }) {
  // 0.5.1-local: result count line + tokenize-based highlight terms.
  const { context, input } = props
  const { dialog, router, tabs, toast } = context.ui
  const dimensions = useTerminalDimensions()
  const theme = () => context.theme.surface("dialog")
  const footerTheme = () => context.theme.surface("dialog.footer")
  const matchFill = createMemo(() => {
    const { background, text, hue } = theme()
    return {
      normal: tint(background.base, hue.accent[300], 0.25),
      // Use the theme's normal ink to shade the selection. The focused ink can
      // be inverted (e.g. classic light), where a lighter fill loses contrast.
      focused: tint(background.action.primary.focused, text.base, 0.24),
    }
  })
  const panelWidth = () => Math.min(DIALOG_WIDTH, dimensions().width - 2)
  const contentWidth = () => Math.max(1, panelWidth() - INSET * 2)
  const listHeight = () => Math.max(2, Math.floor(dimensions().height / 2) - 6)
  const showDetails = () => dimensions().height >= 18
  const compact = () => panelWidth() < 58

  const engineStarted = performance.now()
  const engine = openEngine()
  const engineOpenMs = performance.now() - engineStarted
  const current = input.current ? rootSession(engine, input.current) : undefined
  const [field, setField] = createSignal<InputRenderable>()
  const [scope, setScope] = createSignal(input.scope)
  const [query, setQuery] = createSignal(input.query)
  const [result, setResult] = createSignal({ query: "", hits: [] as Hit[], pending: false, error: "", limit: 0 })
  const [selected, setSelected] = createSignal(0)
  const hits = () => result().hits
  const selectedHit = () => hits()[selected()]
  const rows = createMemo(() => {
    const words = highlightTerms(tokenize(result().query))
    const width = Math.max(1, contentWidth() - SNIPPET_INSET)
    let top = 0
    return hits().map((hit) => {
      const snippet = words.length && hit.msgCount > 0 ? oneLine(hit.snippet) : ""
      const runs = snippetRuns(snippet, words, width)
      const height = runs.length ? 2 : 1
      const row = { hit, runs, height, top }
      top += height
      return row
    })
  })
  const visibleListHeight = () => {
    const last = rows().at(-1)
    return last ? Math.min(last.top + last.height, listHeight()) : 0
  }
  let scroll: ScrollBoxRenderable | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let searches = 0
  let keystrokes = 0
  let scopeToggles = 0
  let opens = 0
  let slowSearches = 0
  let errors = 0
  let firstResultMs = 0
  let maxTotalMs = 0
  let loggedSyncAt = 0
  let dirty = true

  function runSearch(preserveSelection = false) {
    clearTimeout(timer)
    const q = query()
    const active = preserveSelection ? selectedHit()?.sessionId : undefined
    const started = performance.now()
    dirty = false
    searches++
    try {
      const result = search(engine, scope(), input.cwd, q)
      if (!result.ok) throw new Error(result.error ?? "Search index unavailable")
      const { hits, pending, metrics } = result
      const index = active ? Math.max(0, hits.findIndex((hit) => hit.sessionId === active)) : 0
      batch(() => {
        setResult({ query: q, hits, pending, error: "", limit: metrics.limit ?? hits.length })
        setSelected(index)
      })
      reveal(index)
      const totalMs = +(performance.now() - started).toFixed(1)
      if (hits.length && !firstResultMs) firstResultMs = +(performance.now() - input.openedAt).toFixed(1)
      maxTotalMs = Math.max(maxTotalMs, totalMs)
      const slowMs = Math.max(50, Number(process.env.SESSION_FINDER_SLOW_UI_MS) || 100)
      const slow = totalMs > slowMs
      if (slow) slowSearches++
      logEvent("search", {
        rid: input.rid,
        scope: scope(),
        ...queryFields(q),
        top: logContentEnabled() ? hits[0]?.title.slice(0, 60) : undefined,
        hits: hits.length,
        pending,
        keys: keystrokes,
        ...metrics,
        totalMs,
        slow,
      })
      const snap = syncSnapshot()
      if (snap.at && snap.at !== loggedSyncAt) {
        loggedSyncAt = snap.at
        logEvent("sync", { rid: input.rid, ...snap })
        if (snap.slow) logEvent("slow", { rid: input.rid, where: "sync", ms: snap.ms, backlog: snap.backlog, rounds: snap.rounds })
      }
      if (slow) {
        logEvent("slow", {
          rid: input.rid,
          where: "search",
          ms: totalMs,
          threshold: slowMs,
          hits: hits.length,
          pending,
          path: metrics.path,
        })
      }
      if (pending) timer = setTimeout(() => runSearch(true), INDEX_RETRY_DELAY)
    } catch (error) {
      errors++
      const message = errorMessage(error)
      setResult({ query: q, hits: [], pending: false, error: message, limit: 0 })
      logEvent("error", { rid: input.rid, where: "dialog_search", message, qLen: [...q].length })
    }
  }

  function changeQuery(value: string) {
    if (value === query()) return
    keystrokes++
    setQuery(value)
    dirty = true
    clearTimeout(timer)
    timer = setTimeout(runSearch, SEARCH_DELAY)
  }

  function changeScope() {
    const from = scope()
    setScope((value) => value === "dir" ? "anywhere" : "dir")
    scopeToggles++
    logEvent("scope", { rid: input.rid, from, to: scope() })
    runSearch()
  }

  function moveTo(index: number) {
    if (!hits().length) return
    setSelected(index)
    reveal(index)
  }

  function reveal(index: number) {
    const row = rows()[index]
    if (!row || !scroll || scroll.isDestroyed || scroll.height < 1) return
    const bottom = row.top + row.height
    if (row.top < scroll.scrollTop) scroll.scrollTo(row.top)
    else if (bottom > scroll.scrollTop + scroll.height) scroll.scrollTo(bottom - scroll.height)
  }

  function move(delta: number) {
    if (dirty) runSearch()
    const count = hits().length
    if (!count) return
    const next = selected() + delta
    moveTo(next < 0 ? count - 1 : next >= count ? 0 : next)
  }

  function moveToEdge(last: boolean) {
    if (dirty) runSearch()
    moveTo(last ? hits().length - 1 : 0)
  }

  function withSelection(action: (hit: Hit) => void) {
    // Enter immediately after typing must never open a result for the old query.
    if (dirty) runSearch()
    const hit = selectedHit()
    if (hit) action(hit)
  }

  function open(hit: Hit) {
    opens++
    const details = {
      rid: input.rid, action: "enter", id: hit.sessionId,
      title: logContentEnabled() ? hit.title.slice(0, 60) : undefined,
      dir: hit.directory, elapsedMs: Math.round(performance.now() - input.openedAt),
    }
    if (hit.directory === input.cwd) {
      logEvent("open", { ...details, via: "same-dir" })
      const route = router.current()
      dialog.clear()
      if (route.type !== "session" || route.sessionID !== hit.sessionId) {
        router.navigate({ type: "session", sessionID: hit.sessionId })
      }
      return
    }
    const tabbed = tabs.focus(hit.sessionId)
    logEvent("open", { ...details, via: "cross-dir", tabbed })
    if (tabbed) dialog.clear()
    else void copyResume(context, hit, input.rid)
  }

  function clickHit(hit: Hit) {
    if (context.renderer.getSelection()?.getSelectedText()) return
    if (dirty) runSearch()
    const match = hits().find(({ sessionId }) => sessionId === hit.sessionId)
    if (match) open(match)
  }

  function openTab(hit: Hit) {
    opens++
    const opened = tabs.open(hit.sessionId)
    logEvent("open", { rid: input.rid, action: "tab", id: hit.sessionId, ok: opened })
    toast.show(opened
      ? { variant: "success", message: "Opened in a tab" }
      : { variant: "warning", message: "Tabs are disabled. Use Copy resume instead." })
  }

  onMount(() => {
    field()?.focus()
    try {
      const info = engineInfo(engine)
      logEvent("engine_open", {
        rid: input.rid,
        ...info,
        openMs: +engineOpenMs.toFixed(1),
      })
      logEvent("page_open", {
        rid: input.rid,
        scope: scope(),
        ...queryFields(query()),
        cwd: input.cwd,
        navMs: +(performance.now() - input.openedAt).toFixed(1),
        schema: info.schema,
        docs: info.docs,
        sessions: info.sessions,
        sidecarBytes: info.sidecarBytes,
        walBytes: info.walBytes,
        pending: info.pending,
        backlog: info.backlog,
      })
      if (info.pending && info.backlog > 800) {
        logEvent("builder", { rid: input.rid, spawned: maybeSpawnBuilder(input.rid), backlog: info.backlog })
      }
    } catch (error) {
      errors++
      logEvent("error", { rid: input.rid, where: "index_status", message: errorMessage(error) })
    }
    runSearch()
  })
  onCleanup(() => {
    clearTimeout(timer)
    logEvent("page_close", {
      rid: input.rid,
      scope: scope(),
      lifetimeMs: +(performance.now() - input.openedAt).toFixed(0),
      searches,
      keystrokes,
      scopeToggles,
      opens,
      slowSearches,
      errors,
      firstResultMs,
      maxTotalMs,
      ...memFields(),
    })
  })

  // The public select API cannot prefill the filter or render selected details.
  // Use the host dialog shell and the same configurable navigation commands as its pickers.
  const navigation = [
    { id: "dialog.select.prev", title: "Previous item", run: () => move(-1) },
    { id: "dialog.select.next", title: "Next item", run: () => move(1) },
    { id: "dialog.select.page_up", title: "Page up", run: () => move(-10) },
    { id: "dialog.select.page_down", title: "Page down", run: () => move(10) },
    { id: "dialog.select.home", title: "First item", run: () => moveToEdge(false) },
    { id: "dialog.select.end", title: "Last item", run: () => moveToEdge(true) },
    { id: "dialog.select.submit", title: "Open session", run: () => withSelection(open) },
  ]
  const copy = () => withSelection((hit) => { opens++; void copyResume(context, hit, input.rid) })
  const tab = () => withSelection(openTab)
  context.keymap.layer(() => ({
    mode: "modal",
    target: field,
    commands: [
      ...navigation,
      { id: scopeKey, title: "Switch search scope", bind: "ctrl+a", run: changeScope },
      { id: tabKey, title: "Open in a tab", bind: "ctrl+o", enabled: tabs.enabled, run: tab },
      { id: copyKey, title: "Copy resume command", bind: "ctrl+y", run: copy },
    ],
  }))

  function Action(p: { title: string; command: string; run: () => void; disabled?: boolean; secondary?: boolean }) {
    const [hover, setHover] = createSignal(false)
    return (
      <box paddingLeft={1} paddingRight={1} flexShrink={0}
        backgroundColor={hover() && !p.disabled ? footerTheme().background.action[p.secondary ? "secondary" : "primary"].hovered : undefined}
        onMouseOver={() => setHover(true)} onMouseOut={() => setHover(false)}
        onMouseUp={(event) => { if (event.button === MouseButton.LEFT && !p.disabled) p.run() }}
      >
        <text fg={p.disabled ? footerTheme().text.action.primary.disabled : footerTheme().text.base} wrapMode="none">
          {p.title}
          <span style={{ fg: p.disabled ? footerTheme().text.action.primary.disabled : footerTheme().text.muted }}>
            {" " + (context.keymap.shortcuts(p.command)[0] ?? "")}
          </span>
        </text>
      </box>
    )
  }

  const hint = () => compact() ? "Search session content" : scope() === "dir"
    ? "Search session content in this directory" : "Search session content in all projects"
  const scopeLabel = () => scope() === "dir" ? "all projects" : compact() ? "this dir" : "current directory"
  const pendingHint = () => result().pending ? "Indexing sessions…" : undefined
  const fallback = () => result().error ? "Session search unavailable. Close and try again."
    : pendingHint() ?? (query().trim() ? "No matching sessions" : "No sessions available")
  return (
    <box flexDirection="column" gap={1}>
      <box flexDirection="row" paddingLeft={INSET} paddingRight={INSET} gap={2}>
        <input flexGrow={1} minWidth={0} value={input.query}
          placeholder={truncateCols(hint(), Math.max(1, contentWidth() - 5))} placeholderColor={theme().text.muted}
          focusedTextColor={theme().text.formfield.base} focusedBackgroundColor={theme().background.formfield.focused}
          cursorColor={theme().text.base} onInput={changeQuery}
          ref={(value) => { value.traits = { status: "FILTER" }; setField(value) }}
        />
        <Show when={hits().length > 0}>
          <text fg={theme().text.muted} flexShrink={0}>
            {`${hits().length}${hits().length >= (result().limit || hits().length) ? "+" : ""}`}
          </text>
        </Show>
        <text fg={theme().text.muted} flexShrink={0}
          onMouseUp={(event) => { if (event.button === MouseButton.LEFT) dialog.clear() }}>esc</text>
      </box>

      <Show when={hits().length} fallback={
        <box paddingLeft={INSET} paddingRight={INSET}>
          <text fg={result().error ? theme().text.feedback.error.base : theme().text.muted}>{fallback()}</text>
        </box>
      }>
        <box flexDirection="column">
          <scrollbox height={visibleListHeight()} scrollbarOptions={{ visible: false }} ref={(value) => { scroll = value }}>
            <Index each={rows()}>
              {(row, index) => {
                const active = () => index === selected()
                const titleColor = () => active() ? theme().text.action.primary.focused : theme().text.base
                const snippetColor = () => active() ? theme().text.action.secondary.focused : theme().text.muted
                return (
                  <box flexDirection="row" height={row().height} flexShrink={0}
                    onMouseMove={() => setSelected(index)}
                    onMouseUp={(event) => { if (event.button === MouseButton.LEFT) clickHit(row().hit) }}
                  >
                    <text width={1} flexShrink={0} fg={theme().text.formfield.focused}>
                      {active() ? (row().height === 2 ? "┃\n┃" : "┃") : " "}
                    </text>
                    <box flexDirection="column" flexGrow={1} minWidth={0} paddingLeft={INSET - 1} paddingRight={INSET}
                      backgroundColor={active() ? theme().background.action.primary.focused : undefined}>
                      <Show when={row().hit.sessionId === current}>
                        <text position="absolute" left={1} fg={theme().text.formfield.selected}>▪</text>
                      </Show>
                      <box flexDirection="row" minWidth={0}>
                        <text fg={titleColor()} wrapMode="none" overflow="hidden" flexGrow={1}>
                          {truncateCols(oneLine(row().hit.title) || "(untitled)", Math.max(1, contentWidth() - 7))}
                        </text>
                        <text fg={theme().text.muted} flexShrink={0}>
                          {` ${relativeAge(row().hit.timeUpdated)}`}
                        </text>
                      </box>
                      <Show when={row().runs.length}>
                        <text marginLeft={SNIPPET_INSET} fg={snippetColor()} wrapMode="none" overflow="hidden">
                          <Index each={row().runs}>{(run) => (
                            <span style={{
                              fg: run().match ? titleColor() : snippetColor(),
                              bg: run().match ? (active() ? matchFill().focused : matchFill().normal) : undefined,
                            }}>
                              {run().text}
                            </span>
                          )}</Index>
                        </text>
                      </Show>
                    </box>
                  </box>
                )
              }}
            </Index>
          </scrollbox>
          <Show when={showDetails() && selectedHit() && (result().pending || scope() === "anywhere")}>
            <box paddingTop={1} paddingLeft={INSET} paddingRight={INSET}>
              <Show when={pendingHint()}>
                {(message) => <text fg={theme().text.muted}>{message()}</text>}
              </Show>
              <Show when={scope() === "anywhere"}>
                <text fg={theme().text.muted} wrapMode="none" overflow="hidden">
                  {compactPath(context.ui.format.path(selectedHit()?.directory ?? ""), contentWidth())}
                </text>
              </Show>
            </box>
          </Show>
        </box>
      </Show>

      <box flexDirection="row" flexWrap="wrap" justifyContent="space-between" paddingLeft={INSET - 1} paddingRight={INSET - 1}
        paddingTop={1} paddingBottom={1} backgroundColor={theme().background.raised.high}>
        <Action title={scopeLabel()} command={scopeKey} run={changeScope} secondary />
        <box flexDirection={panelWidth() < 37 ? "column" : "row"} columnGap={1}>
          <Show when={tabs.enabled()}>
            <Action title={compact() ? "tab" : "new tab"} command={tabKey} run={tab} disabled={!selectedHit()} />
          </Show>
          <Action title={compact() ? "copy" : "copy resume"} command={copyKey} run={copy} disabled={!selectedHit()} />
        </box>
      </box>
    </box>
  )
}

export default Plugin.define({
  id: "session-finder",
  setup(context) {
    logEvent("plugin_setup", {
      role: "tui",
      app: context.app.version,
      themeMode: context.themeMode,
      log: logPath(),
      platform: process.platform,
      arch: process.arch,
      bun: Bun.version,
      cwd: context.location?.directory,
      ...memFields(),
    })
    let showing = false
    function show(scope: Scope, raw?: string) {
      const rid = Math.random().toString(36).slice(2, 10)
      const openedAt = performance.now()
      const origin = context.ui.router.current()
      const cwd = context.location?.directory ?? context.data.location.default().directory
      const query = (raw ?? "").trim()
      const current = origin.type === "session" ? origin.sessionID : undefined
      logEvent("command", { rid, scope, ...queryFields(query), origin: origin.type, cwd })
      const dialog = context.ui.dialog
      dialog.show(() => <FinderDialog context={context} input={{ scope, query, cwd, current, openedAt, rid }} />, () => { showing = false })
      showing = true
      dialog.set({ size: "large" })
    }
    context.keymap.layer(() => {
      // OpenCode inserts argument-taking commands when selected in autocomplete.
      // Invoke directly there; keep `/find <query>` on the normal prompt submit path.
      const acceptsArguments = context.keymap.mode.current() === "autocomplete" ? undefined : true as const
      return {
        mode: "global",
        commands: [
          {
            id: "session-finder.dir", title: "Find session by content — This directory", group: "Sessions",
            palette: true, slash: { name: "find", arguments: acceptsArguments }, run: (input) => show("dir", input),
          },
          {
            id: "session-finder.anywhere", title: "Find session by content — All projects", group: "Sessions",
            palette: true, slash: { name: "find-all", arguments: acceptsArguments }, run: (input) => show("anywhere", input),
          },
        ],
      }
    })
    return () => { if (showing) context.ui.dialog.clear() }
  },
})
