import { createHash } from "node:crypto"

/** 仅允许进入指标日志的 stock 工具名；其他工具名（包括用户输入）不得落盘。 */
export type StockTool = "read" | "glob" | "grep" | "shell"
export const stockTools: ReadonlySet<string> = new Set(["read", "glob", "grep", "shell"])

const referencePattern = /^lc1_[0-9a-f]{32}$/
const archiveKeyPattern = /^[0-9a-f]{32}$/

/**
 * 由归档引用派生同会话匿名关联标识：对完整引用做带域分隔的 SHA-256 后取前 32 位小写十六进制。
 * 无状态、不输出原引用，同一引用跨重启始终得到同一摘要；引用本身已绑定会话、消息、工具调用
 * 与原文哈希。截断摘要在理论上可能与另一引用碰撞（概率低但不为零），消费端按归档计数时须
 * 按 archiveKey 分组去重，不得把日志行数当作归档数。
 */
export function archiveKeyForReference(reference: unknown): string | undefined {
  if (typeof reference !== "string" || !referencePattern.test(reference)) return undefined
  try {
    return createHash("sha256").update(`opencode-live-compact:archive:v1:${reference}`).digest("hex").slice(0, 32)
  } catch {
    return undefined
  }
}

/** 按 Unicode 码点计数（与 recall 的 offset/nextOffset 口径一致）；不构造中间数组，避免大文本额外分配。 */
export function codePointLength(text: string): number {
  let count = 0
  for (const _point of text) count++
  return count
}

/** 指标字段的二次白名单校验：不合法的摘要、工具名或计数一律省略，绝不原样落盘。 */
export function validArchiveKey(value: unknown): string | undefined {
  return typeof value === "string" && archiveKeyPattern.test(value) ? value : undefined
}

export function validStockTool(value: unknown): StockTool | undefined {
  return typeof value === "string" && stockTools.has(value) ? value as StockTool : undefined
}

export function validCharCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}
