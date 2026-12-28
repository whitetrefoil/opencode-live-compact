import { appendFile } from "node:fs/promises"
import type { Config } from "../config.ts"
import type { PlanningDiagnostics } from "../engine/planner.ts"
import { validArchiveKey, validCharCount, validStockTool, type StockTool } from "./archive-key.ts"

type Measurement =
  | { event: "cut" | "replacement"; count: number; strategy?: "spans" | "individual"; durationMs: number; planningMs?: number; applicationMs?: number; estimatedSavedTokens: number; estimatedCacheSuffixTokens: number; dryRun: boolean }
  | { event: "planning"; reason: string; strategy?: "spans" | "individual"; counts?: Record<string, number>; durationMs: number;
      contextTokens?: number; scoreUnit?: "prefix-weighted-savings";
      alternatives?: { individual: PlanningDiagnostics; spans: PlanningDiagnostics } }
  | { event: "context"; messageCount: number; durationMs: number }
  | { event: "recall"; success: boolean; archiveKey?: string; offset?: number; returnedChars?: number; totalChars?: number; hasMore?: boolean; queryMode?: boolean }
  | { event: "search"; success: boolean }
  | { event: "ingress"; estimatedSavedTokens: number; archiveKey?: string; tool?: StockTool; originalChars?: number; previewChars?: number }
  | { event: "fallback"; operation: string }

/**
 * ingress/recall 指标的最后一道隐私门：只保留已约定的数值/布尔字段与白名单工具名、摘要格式，
 * 其余任何字段（原文、路径、查询、原始引用、callID 等）即使由调用方误传也不会进入状态或日志行。
 * 其他事件保持原样以兼容既有统计；totals 聚合口径不变。
 */
function sanitizeMeasurement(measurement: Measurement): Measurement {
  if (measurement.event === "ingress") {
    const out: Extract<Measurement, { event: "ingress" }> = {
      event: "ingress",
      estimatedSavedTokens: Number.isFinite(measurement.estimatedSavedTokens) ? measurement.estimatedSavedTokens : 0,
    }
    const archiveKey = validArchiveKey(measurement.archiveKey)
    if (archiveKey !== undefined) out.archiveKey = archiveKey
    const tool = validStockTool(measurement.tool)
    if (tool !== undefined) out.tool = tool
    const originalChars = validCharCount(measurement.originalChars)
    if (originalChars !== undefined) out.originalChars = originalChars
    const previewChars = validCharCount(measurement.previewChars)
    if (previewChars !== undefined) out.previewChars = previewChars
    return out
  }
  if (measurement.event === "recall") {
    const out: Extract<Measurement, { event: "recall" }> = { event: "recall", success: measurement.success === true }
    const archiveKey = validArchiveKey(measurement.archiveKey)
    if (archiveKey !== undefined) out.archiveKey = archiveKey
    const offset = validCharCount(measurement.offset)
    if (offset !== undefined) out.offset = offset
    const returnedChars = validCharCount(measurement.returnedChars)
    if (returnedChars !== undefined) out.returnedChars = returnedChars
    const totalChars = validCharCount(measurement.totalChars)
    if (totalChars !== undefined) out.totalChars = totalChars
    if (typeof measurement.hasMore === "boolean") out.hasMore = measurement.hasMore
    if (typeof measurement.queryMode === "boolean") out.queryMode = measurement.queryMode
    return out
  }
  return measurement
}

/** 当前插件实例内按会话累计的统计；只含计数与估算值，不保存会话内容。 */
export interface CollectorTotals {
  /** 实际应用的压缩批次数；排除 dryRun、仅规划与 context。 */
  batches: number
  /** 实际压缩条目数，累加 replacement 的 count。 */
  count: number
  /** L2 实际压缩的估算净省 token。 */
  estimatedSavedTokens: number
  /** L2 实际压缩的估算缓存重建后缀 token，不含 L1 入站估省。 */
  estimatedCacheSuffixTokens: number
  /** L2 与 L1 合计估算节省 token。 */
  totalEstimatedSavedTokens: number
  /** L1 入站改写次数。 */
  ingressCount: number
  /** L1 入站改写的估算节省 token。 */
  ingressEstimatedSavedTokens: number
  recallSuccess: number
  recallFailure: number
  searchSuccess: number
  searchFailure: number
  /** 跳过原因分布；只记录原因标识，不含会话内容。 */
  skipReasons: Record<string, number>
}

const emptyTotals = (): CollectorTotals => ({
  batches: 0, count: 0, estimatedSavedTokens: 0, estimatedCacheSuffixTokens: 0, totalEstimatedSavedTokens: 0,
  ingressCount: 0, ingressEstimatedSavedTokens: 0,
  recallSuccess: 0, recallFailure: 0, searchSuccess: 0, searchFailure: 0,
  skipReasons: {},
})

const cloneTotals = (totals: CollectorTotals): CollectorTotals => ({ ...totals, skipReasons: { ...totals.skipReasons } })

function accumulate(totals: CollectorTotals, measurement: Measurement) {
  switch (measurement.event) {
    case "replacement":
      // 只累计真正应用的压缩批次；dryRun 事件不计入。
      if (measurement.dryRun) return
      totals.batches++
      totals.count += measurement.count
      if (Number.isFinite(measurement.estimatedSavedTokens) && measurement.estimatedSavedTokens > 0) {
        totals.estimatedSavedTokens += measurement.estimatedSavedTokens
        totals.totalEstimatedSavedTokens += measurement.estimatedSavedTokens
      }
      if (Number.isFinite(measurement.estimatedCacheSuffixTokens) && measurement.estimatedCacheSuffixTokens > 0) {
        totals.estimatedCacheSuffixTokens += measurement.estimatedCacheSuffixTokens
      }
      return
    case "planning":
      // admitted 表示成功决策，不属于跳过原因。
      if (measurement.reason !== "admitted") {
        totals.skipReasons[measurement.reason] = (totals.skipReasons[measurement.reason] ?? 0) + 1
      }
      return
    case "recall":
      if (measurement.success) totals.recallSuccess++
      else totals.recallFailure++
      return
    case "search":
      if (measurement.success) totals.searchSuccess++
      else totals.searchFailure++
      return
    case "ingress":
      // L1 单列次数与估省，并计入总估省；不计入 L2 的缓存重建后缀。
      totals.ingressCount++
      if (Number.isFinite(measurement.estimatedSavedTokens) && measurement.estimatedSavedTokens > 0) {
        totals.ingressEstimatedSavedTokens += measurement.estimatedSavedTokens
        totals.totalEstimatedSavedTokens += measurement.estimatedSavedTokens
      }
      return
    case "cut":
    case "context":
    case "fallback":
      return
  }
}

export function createCollector(config: Config) {
  let pending = Promise.resolve()
  const states = new Map<string, { last: Measurement; planning?: Measurement; warning?: Measurement }>()
  const totals = new Map<string, CollectorTotals>()
  const emitted = new Map<string, string>()
  const status = (sessionID: string) => {
    const snapshot = cloneTotals(totals.get(sessionID) ?? emptyTotals())
    const state = states.get(sessionID)
    return state ? { ...state, totals: snapshot } : { state: "waiting-for-completed-turn", totals: snapshot }
  }

  const report = (sessionID: string, rawMeasurement: Measurement) => {
    const measurement = sanitizeMeasurement(rawMeasurement)
    if (measurement.event !== "context") {
      const previous = states.get(sessionID)
      states.set(sessionID, { ...previous, last: measurement,
        ...(measurement.event === "planning" ? { planning: measurement } : {}),
        ...(measurement.event === "fallback" ? { warning: measurement } : {}) })
      const sessionTotals = totals.get(sessionID) ?? emptyTotals()
      accumulate(sessionTotals, measurement)
      totals.set(sessionID, sessionTotals)
      if (states.size > 128) {
        const oldest = states.keys().next().value!
        states.delete(oldest)
        emitted.delete(oldest)
        totals.delete(oldest)
      }
    }
    // 实际写行条件：diagnostics 开启后才输出整行（metricsFile 存在时写文件，否则写控制台）；
    // 仅设置 metricsFile 而 diagnostics 关闭时不写行，只保留上方状态与 totals 内存计数。
    // 调用方（ingress/recall）据此跳过无输出时的整段码点扫描与摘要哈希。
    if (!config.diagnostics) {
      const reason = measurement.event === "planning" ? measurement.reason
        : measurement.event === "fallback" ? measurement.operation : undefined
      if (reason) {
        const key = `${measurement.event}:${reason}`
        if (emitted.get(sessionID) !== key) {
          emitted.set(sessionID, key)
          const warning = measurement.event === "fallback" || reason === "archive-unavailable"
          console.error(`[opencode-live-compact] ${warning ? "WARN" : "INFO"} ${JSON.stringify({ sessionID, reason })}`)
        }
      }
      return
    }
    const row = JSON.stringify({ time: new Date().toISOString(), sessionID, ...measurement })
    const file = config.metricsFile
    if (!file) {
      console.error(`[opencode-live-compact] ${row}`)
      return
    }
    pending = pending.then(() => appendFile(file, row + "\n", { mode: 0o600 })).catch(() => {})
  }
  return { report, flush: () => pending, status }
}

export type Collector = Pick<ReturnType<typeof createCollector>, "report" | "flush">
