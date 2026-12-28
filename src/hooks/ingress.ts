import type { Context } from "@opencode/plugin/promise/plugin"
import type { Config } from "../config.ts"
import type { Candidate } from "../engine/eligibility.ts"
import { eligibleResult } from "../engine/eligibility.ts"
import { reduce } from "../engine/reducer.ts"
import { archiveKeyForReference, codePointLength, validStockTool } from "../metrics/archive-key.ts"
import type { Collector } from "../metrics/collector.ts"
import type { RecoveryIdentity } from "../recovery/integrity.ts"
import type { RecoveryStore } from "../recovery/store.ts"
import { estimateTokens } from "./context.ts"

// 仅处理可直接验证的 stock 工具文本结果；未知 MCP 或自定义结构化结果一律原样放行。
const supportedTools = new Set(["read", "glob", "grep", "shell"])
const ingressPartID = "ingress-v1"

type TextPart = { readonly type: "text"; readonly text: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** 只接受纯文本内容块，拒绝多模态、缺失内容或带附加字段的结构化文本。 */
function textParts(content: unknown): TextPart[] | undefined {
  if (!Array.isArray(content) || content.length < 1 || content.length > 2) return undefined
  const parts: TextPart[] = []
  for (const item of content) {
    if (!isRecord(item) || Object.keys(item).length !== 2 || item.type !== "text" || typeof item.text !== "string") return undefined
    parts.push({ type: "text", text: item.text })
  }
  return parts
}

/**
 * 可选 L1 入站改写：在工具完成、结果进入会话前备份原文，再仅缩短模型可见文本。
 * 结构化 output、metadata、退出提示与原始 callID 保持不变；任何失败都保留原结果。
 */
export async function registerIngress(ctx: Context, config: Config, store: RecoveryStore, metrics: Collector) {
  if (!config.ingress || config.dryRun) return undefined
  const report = (sessionID: string, measurement: Parameters<Collector["report"]>[1]) => {
    try { metrics.report(sessionID, measurement) } catch { /* 观测失败不得改变工具结果 */ }
  }
  try {
    return await ctx.tool.hook("execute.after", async (event) => {
      const sessionID = typeof event.sessionID === "string" ? event.sessionID : ""
      try {
        if (event.status !== "completed") return
        if (!supportedTools.has(event.tool)) return
        // 2.6.7 的 Code Mode 嵌套调用携带 codemode=true，跳过以保留结构化消费者语义。
        if ("codemode" in event && (event as { codemode?: unknown }).codemode === true) return
        const { messageID, id, input, tool } = event
        if (!sessionID || typeof messageID !== "string" || !messageID || typeof id !== "string" || !id) return
        const result = event.result
        if (!isRecord(result)) return
        const parts = textParts(result.content)
        if (!parts) return
        const metadata = isRecord(result.metadata) ? result.metadata : undefined
        // 与 L2 单条结果一致：messageID 指向工具调用所在消息，callID 保留原始工具调用 ID。
        const identity: RecoveryIdentity = { sessionID, messageID, partID: ingressPartID, callID: id, tool }
        const wireContent: [TextPart, ...TextPart[]] = [
          { type: "text", text: parts[0]!.text },
          ...parts.slice(1).map(part => ({ type: "text" as const, text: part.text })),
        ]
        const candidate = {
          identity,
          tool: {
            id, name: tool, type: "tool", time: { created: 0 },
            state: { status: "completed", input: isRecord(input) ? input : {}, metadata, content: wireContent },
          },
          suffixTokens: 0,
        } as unknown as Candidate
        const parsed = eligibleResult(candidate)
        if (!parsed) return
        const cut = reduce(candidate, estimateTokens, config.ingressMinimumTokens, parsed, "ingress")
        if (!cut) return
        // 必须等待可靠备份成功后才能改写模型可见结果。
        const preserved = await store.preserve({
          identity, reference: cut.reference, sourceHash: cut.sourceHash,
          checkpoint: cut.replacement, original: cut.sourceText,
        })
        if (!preserved) {
          report(sessionID, { event: "fallback", operation: "ingress-archive-unavailable" })
          return
        }
        const content: TextPart[] = parts.length === 1
          ? [{ type: "text", text: cut.replacement }]
          : [{ type: "text", text: cut.replacement }, { type: "text", text: parts[1]!.text }]
        // 指标字段在本机内派生（摘要标识 + 白名单工具 + 码点计数），计算异常不得阻断已备份的改写；
        // originalChars/previewChars 与 recall 的 totalChars 同口径（均为首段原文/替换文本码点数，
        // 不含 shell 第二段退出提示），供消费端按 archiveKey 关联 ingress 与后续 recall。
        // collector 仅在 diagnostics 开启时输出指标行（metricsFile 单独设置并不写行），
        // 故关闭时跳过摘要哈希与整段码点扫描，只上报既有字段、保留原有内存计数。
        let ingressFields: { archiveKey?: string; tool?: ReturnType<typeof validStockTool>; originalChars?: number; previewChars?: number } = {}
        if (config.diagnostics) {
          try {
            const archiveKey = archiveKeyForReference(cut.reference)
            const stockTool = validStockTool(tool)
            ingressFields = {
              ...(archiveKey !== undefined ? { archiveKey } : {}),
              ...(stockTool !== undefined ? { tool: stockTool } : {}),
              originalChars: codePointLength(cut.sourceText),
              previewChars: codePointLength(cut.replacement),
            }
          } catch { ingressFields = {} }
        }
        // 不改动 output 与 metadata，避免破坏结构化消费者或丢失诊断信息。
        event.result = { ...result, content }
        report(sessionID, { event: "ingress", estimatedSavedTokens: cut.estimatedSavingsTokens, ...ingressFields })
      } catch {
        report(sessionID, { event: "fallback", operation: "ingress" })
      }
    })
  } catch {
    report("", { event: "fallback", operation: "ingress-registration" })
    return undefined
  }
}
