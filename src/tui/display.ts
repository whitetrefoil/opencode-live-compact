import type { ModelRef, SessionMessageAssistantTool, SessionMessageInfo } from "@opencode/client"

type Receipt = { version: 1; beforeTokens: number; afterTokens: number; items: Record<string, number> }
export type SessionDisplay = {
  usage?: { tokens: number; estimated: boolean }
  lastCut?: Receipt
  recall?: string
  find?: string
}

const integer = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value)
const sameModel = (left: ModelRef | undefined, right: ModelRef | undefined) => !!left && !!right &&
  left.id === right.id && left.providerID === right.providerID && (left.variant ?? "default") === (right.variant ?? "default")
const categories = new Set(["read", "grep", "glob", "shell", "assistant_text", "node-tests", "typescript"])

function receipt(value: unknown): Receipt | undefined {
  if (!object(value) || value.version !== 1 || !integer(value.beforeTokens) || !integer(value.afterTokens) ||
      value.afterTokens >= value.beforeTokens || !object(value.items)) return
  const items: Record<string, number> = {}
  for (const [kind, count] of Object.entries(value.items)) {
    if (!categories.has(kind) || !integer(count) || !count) return
    items[kind] = count
  }
  if (Object.keys(items).length === 0) return
  return { version: 1, beforeTokens: value.beforeTokens, afterTokens: value.afterTokens, items }
}

function recallLabel(tool: SessionMessageAssistantTool): string {
  if (tool.state.status === "streaming" || tool.state.status === "running") return "Retrieving…"
  if (tool.state.status === "error") return "Recall did not complete"
  const part = tool.state.content[0]
  // Only decode bounded output from the named recovery tool. Never display its payload.
  if (tool.state.content.length !== 1 || part?.type !== "text" || part.text.length > 30_000) return "Recall result unavailable"
  let result: unknown
  try { result = JSON.parse(part.text) } catch { return "Recall result unavailable" }
  if (!object(result)) return "Recall result unavailable"
  if (result.status === "ok" && typeof result.text === "string" &&
      (result.nextOffset === null || integer(result.nextOffset))) {
    return `Retrieved ${Array.from(result.text).length} characters${result.nextOffset === null ? "" : " · more available"}`
  }
  if (result.status === "invalid_range") return "Recall · invalid range"
  if (result.status === "no_match") return "Recall · no match"
  if (result.status === "invalid_query") return "Recall · invalid query"
  const reasons = ["missing", "expired", "unreadable", "storage-unavailable"]
  if (result.status === "unavailable" && typeof result.reason === "string" && reasons.includes(result.reason))
    return `Recall · ${result.reason}`
  return "Recall result unavailable"
}

const findLabels = new Map([
  ["invalid_input", "Search · invalid input"],
  ["invalid_query", "Search · invalid query"],
  ["invalid_call_id", "Search · invalid call ID"],
  ["invalid_cursor", "Search · invalid cursor"],
  ["invalid_limit", "Search · invalid limit"],
  ["storage-unavailable", "Search · storage-unavailable"],
])

function findLabel(tool: SessionMessageAssistantTool): string {
  if (tool.state.status === "streaming" || tool.state.status === "running") return "Searching…"
  if (tool.state.status === "error") return "Search did not complete"
  const part = tool.state.content[0]
  // Only decode bounded output from the named search tool. Never display its query, call ID or matches.
  if (tool.state.content.length !== 1 || part?.type !== "text" || part.text.length > 30_000) return "Search result unavailable"
  let result: unknown
  try { result = JSON.parse(part.text) } catch { return "Search result unavailable" }
  if (!object(result)) return "Search result unavailable"
  if (result.status === "ok" && Array.isArray(result.matches)) {
    return `Found ${result.matches.length} matches${result.incomplete === true ? " · more available" : ""}`
  }
  const label = typeof result.status === "string" ? findLabels.get(result.status) : undefined
  return label ?? "Search result unavailable"
}

// Read only the latest relevant events. Skip full tool output and native replacement windows.
export function sessionDisplay(messages: readonly SessionMessageInfo[], model: ModelRef | undefined): SessionDisplay {
  const view: SessionDisplay = {}
  let stopUsage = !model, stopCut = !model, interrupted = false
  const seen = new Set<string>()
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!
    if (seen.has(message.id)) continue
    seen.add(message.id)
    if (message.type === "idle" && message.outcome === "interrupted") interrupted = true
    if (message.type === "model-switched") { stopUsage = true; stopCut = true }
    if (message.type === "compaction" && message.status === "completed") {
      if (message.metadata?.liveCompact === "replacement-v1" && sameModel(model, message.model)) {
        const cut = receipt(message.metadata.liveCompactReceipt)
        if (!stopUsage && cut) view.usage = { tokens: cut.afterTokens, estimated: true }
        if (!stopCut && cut) view.lastCut = cut
      }
      if (message.metadata?.liveCompact !== "replacement-noop") { stopUsage = true; stopCut = true }
    }
    if (message.type === "assistant") {
      if (!stopUsage && sameModel(model, message.model) && !message.error && message.tokens) {
        const { input, cache } = message.tokens
        const total = input + cache.read + cache.write
        if (integer(total) && total > 0) {
          view.usage = { tokens: total, estimated: false }
          stopUsage = true
        }
      }
      if (!view.recall) {
        const tool = message.content.findLast(part => part.type === "tool" && part.name === "live_compact_recall")
        if (tool?.type === "tool") {
          view.recall = recallLabel(tool)
          if (interrupted && (view.recall === "Retrieving…" || tool.state.status === "error")) view.recall = "Recall interrupted"
        }
      }
      if (!view.find) {
        const tool = message.content.findLast(part => part.type === "tool" && part.name === "live_compact_find")
        if (tool?.type === "tool") {
          view.find = findLabel(tool)
          if (interrupted && (view.find === "Searching…" || tool.state.status === "error")) view.find = "Search interrupted"
        }
      }
    }
    if (stopUsage && stopCut && view.recall && view.find) break
  }
  return view
}

const number = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 })

export function displayLines(view: SessionDisplay, limit: number | undefined, width: number): string {
  const lines: string[] = []
  if (view.usage) {
    const usage = view.usage
    const amount = (usage.estimated ? "~" : "") + number.format(usage.tokens)
    const validLimit = integer(limit) && limit > 0
    const percent = validLimit ? Math.round(100 * usage.tokens / limit) : undefined
    const filled = percent === undefined ? 0 : Math.min(8, Math.round(percent * 8 / 100))
    const bar = percent !== undefined && width >= 64 ? "[" + "━".repeat(filled) + "·".repeat(8 - filled) + "] " : ""
    const value = width < 64 ? amount + (validLimit ? " " + percent + "%" : "") :
      amount + (validLimit ? " / " + number.format(limit) + " (" + percent + "%)" : " tokens")
    lines.push(`Context ${bar}${value}`)
  }
  if (view.lastCut) {
    const { beforeTokens, afterTokens, items } = view.lastCut
    const saved = number.format(beforeTokens - afterTokens)
    const pct = Math.round((beforeTokens - afterTokens) * 100 / beforeTokens)
    const kinds = Object.entries(items).map(([kind, count]) => count + " " + (kind === "assistant_text" ? "text" : kind)).join(", ")
    lines.push(width < 64 ? `−~${saved}` :
      `Live Compact · ~${number.format(beforeTokens)} → ~${number.format(afterTokens)} · ~${saved} removed (${pct}%) · ${kinds}`)
  }
  if (view.recall) lines.push(view.recall)
  if (view.find) lines.push(view.find)
  return lines.join(width < 64 ? " · " : "\n")
}
