/**
 * Pure text layout helpers for the finder UI. No opencode/runtime imports so
 * they can be unit-tested directly with bun:test.
 */

/** Wide (CJK/emoji) code points occupy two terminal columns. */
export function isWideChar(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff)
  )
}

function charWidth(cp: number): number {
  return isWideChar(cp) ? 2 : 1
}

export function displayWidth(s: string): number {
  let width = 0
  for (const ch of s) width += charWidth(ch.codePointAt(0) ?? 0)
  return width
}

export function truncateCols(s: string, maxCols: number): string {
  if (displayWidth(s) <= maxCols) return s
  let width = 0
  let out = ""
  for (const ch of s) {
    const w = displayWidth(ch)
    if (width + w > maxCols - 1) break
    out += ch
    width += w
  }
  return out + "…"
}

/**
 * Compact age label for the result list: now / 5m / 3h / 2d / 4mo / 1y.
 * Pure so the UI and the tests agree on the boundaries.
 */
export function relativeAge(timeUpdated: number, now = Date.now()): string {
  const minutes = Math.floor(Math.max(0, now - timeUpdated) / 60_000)
  if (minutes < 1) return "now"
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h`
  const days = Math.floor(hours / 24)
  if (days < 30) return `${days}d`
  const months = Math.floor(days / 30)
  if (months < 12) return `${months}mo`
  return `${Math.floor(days / 365)}y`
}

/** Fit a snippet to one line and mark only its first literal match. */
export function snippetRuns(text: string, terms: readonly string[], maxCols: number): Array<{ text: string; match: boolean }> {
  if (!text || maxCols < 1) return []
  let first: RegExpExecArray | undefined
  for (const term of terms) {
    if (!term) continue
    const literal = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    const match = new RegExp(literal, "iu").exec(text)
    if (match && (
      !first || match.index < first.index || (match.index === first.index && match[0].length > first[0].length)
    )) {
      first = match
    }
  }
  if (!first) return [{ text: truncateCols(text, maxCols), match: false }]

  let start = 0
  if (displayWidth(text) > maxCols) {
    start = first.index
    // Protect the hit before adding up to six columns of context and ellipses.
    let budget = Math.min(6, Math.max(0, maxCols - displayWidth(first[0]) - 2))
    for (const ch of Array.from(text.slice(0, start)).reverse()) {
      const width = displayWidth(ch)
      if (width > budget) break
      budget -= width
      start -= ch.length
    }
  }
  const prefix = start ? "…" : ""
  const line = prefix + text.slice(start)
  const visible = truncateCols(line, maxCols)
  const from = prefix.length + first.index - start
  const end = visible === line ? visible.length : visible.length - 1 // Leave the trailing ellipsis unmarked.
  const to = Math.min(from + first[0].length, end)
  if (from >= to) return [{ text: visible, match: false }]
  return [
    { text: visible.slice(0, from), match: false },
    { text: visible.slice(from, to), match: true },
    { text: visible.slice(to), match: false },
  ].filter((run) => run.text)
}
