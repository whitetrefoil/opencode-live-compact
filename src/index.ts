import { Plugin } from "@opencode/plugin"
import { readConfig } from "./config.ts"
import { registerIngress } from "./hooks/ingress.ts"
import { replacementHooks } from "./hooks/replacement.ts"
import { watchSessionEvents } from "./hooks/session.ts"
import { createCollector } from "./metrics/collector.ts"
import { archiveKeyForReference } from "./metrics/archive-key.ts"
import { maxRecallCodePoints, maxRecallQueryCodePoints, restoreWithDiagnostics } from "./recovery/restore.ts"
import { defaultFindMatches, findArchives, maxFindCallIDCodePoints, maxFindMatches } from "./recovery/search.ts"
import { RecoveryStore } from "./recovery/store.ts"

export default Plugin.define({
  id: "opencode-live-compact",
  async setup(ctx) {
    const config = readConfig(ctx.options)
    const metrics = createCollector(config)
    const store = new RecoveryStore({
      directory: config.archiveDirectory,
      maxBytes: config.archiveMaxBytes,
      maxRecords: config.archiveMaxRecords,
      retentionMs: config.archiveRetentionMs,
    })
    const registrations: { dispose(): Promise<void> }[] = []
    const replacement = replacementHooks(ctx, config, store, metrics)
    const stop = watchSessionEvents(ctx, store, metrics, config.dryRun)
    const cleanup = async () => {
      await Promise.allSettled(registrations.map((registration) => registration.dispose()))
      await stop()
      await Promise.allSettled([store.close(), metrics.flush()])
    }

    try {
      registrations.push(await ctx.session.hook("compaction", replacement.compaction))
      registrations.push(await ctx.session.hook("experimental.idle", replacement.idle))
      registrations.push(await ctx.tool.transform((editor) => {
        editor.add({
          name: "live_compact_status",
          description: "Check this session's latest Live Compact planning or failure reason, in-memory cumulative statistics for this plugin instance, and on-disk persistent archive usage; pending counts only uncommitted records within an active lease. If the archive catalog cannot be read, archive is {\"unavailable\": true}. Contains no conversation content.",
          options: { codemode: false },
          input: { type: "object", properties: {}, additionalProperties: false },
          execute: async (_input, { sessionID }) => {
            let archive: Awaited<ReturnType<RecoveryStore["sessionUsage"]>> | { unavailable: true }
            try { archive = await store.sessionUsage(sessionID) } catch { archive = { unavailable: true } }
            return { content: JSON.stringify({ ...metrics.status(sessionID), archive }) }
          },
        })
        editor.add({
          name: "live_compact_recall",
          description: "Retrieve exact text from a Live Compact checkpoint in this session. Use the reference printed in the checkpoint and continue with nextOffset as needed. If you do not have a reference yet or need to locate content across this session's archives, call live_compact_find first. Optional query performs a case-sensitive literal search within that reference from offset and returns the first match with bounded context; when a query search succeeds it also returns nextQueryOffset, and to continue searching the same reference call again with the same reference and query and set offset to nextQueryOffset.",
          options: { codemode: false },
          input: {
            type: "object",
            properties: {
              reference: { type: "string", pattern: "^lc1_[0-9a-f]{32}$" },
              offset: { type: "integer", minimum: 0, description: "Zero-based Unicode code point offset in the original text." },
              limit: { type: "integer", minimum: 1, maximum: maxRecallCodePoints },
              query: { type: "string", minLength: 1, maxLength: maxRecallQueryCodePoints,
                description: "Optional literal text to find from offset. Returns matchOffset, matchLength, a bounded context page and nextQueryOffset." },
            },
            required: ["reference"],
            additionalProperties: false,
          },
          execute: async (input, { sessionID }) => {
            const { reference, offset, limit, query } = input as { reference: string; offset?: number; limit?: number; query?: string }
            // collector 仅在 diagnostics 开启时输出指标行（metricsFile 单独设置并不写行）：
            // 关闭时不做整段计数或摘要哈希，diagnostics 只剩无扫描的区间/布尔标记，内存 totals 照常累计。
            const { result, diagnostics } = await restoreWithDiagnostics(
              store, sessionID, reference, offset, limit, query, { collectCounts: config.diagnostics },
            )
            // 指标只含摘要标识、实际回读区间与计数/布尔标记，绝不含引用、查询或原文；
            // 派生或上报失败不得影响已成功的回读结果。失败行仅含 success、queryMode 与合法引用时的 archiveKey。
            try {
              const archiveKey = config.diagnostics
                ? archiveKeyForReference("reference" in result ? result.reference : reference)
                : undefined
              metrics.report(sessionID, {
                event: "recall",
                success: result.status === "ok",
                ...diagnostics,
                ...(archiveKey !== undefined ? { archiveKey } : {}),
              })
            } catch { /* 观测失败不得改变工具结果 */ }
            return { content: JSON.stringify(result) }
          },
        })
        editor.add({
          name: "live_compact_find",
          description: "Locate archived Live Compact references in this session by exact literal query or exact tool callID. Provide exactly one of query or callID; providing both or neither returns invalid_input. Searches the current session's committed, active archives. When the result has incomplete: true, call again with nextCursor as cursor until incomplete is false. Returns only reference locations and offsets for live_compact_recall, never archived text, arguments or reasoning.",
          options: { codemode: false },
          input: {
            type: "object",
            properties: {
              query: { type: "string", minLength: 1, maxLength: maxRecallQueryCodePoints,
                description: "Case-sensitive literal text to locate in archived content." },
              callID: { type: "string", minLength: 1, maxLength: maxFindCallIDCodePoints,
                description: "Exact tool call ID to locate in archived tool results." },
              cursor: { type: "string", pattern: "^(0|[1-9][0-9]{0,15})$",
                description: "Opaque continuation cursor returned by an earlier incomplete search." },
              limit: { type: "integer", minimum: 1, maximum: maxFindMatches,
                description: `Maximum matches to return; defaults to ${defaultFindMatches}.` },
            },
            additionalProperties: false,
          },
          execute: async (input, { sessionID }) => {
            const result = await findArchives(store, sessionID, input as Parameters<typeof findArchives>[2])
            metrics.report(sessionID, { event: "search", success: result.status === "ok" })
            return { content: JSON.stringify(result) }
          },
        })
      }))
      const ingress = await registerIngress(ctx, config, store, metrics)
      if (ingress) registrations.push(ingress)
      await ctx.tool.reload()
      registrations.push(await ctx.session.hook("context", replacement.context))
    } catch {
      metrics.report("", { event: "fallback", operation: "setup" })
      await cleanup()
      return
    }
    return cleanup
  },
})
