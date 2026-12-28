import type { SessionContext } from "@opencode/plugin/promise/session"
import { isPhaseReminderPart, isRequestOnlyUser } from "../recovery/integrity.ts"

export const estimateTokens = (text: string) => Math.ceil(Buffer.byteLength(text, "utf8") / 4)

type Message = SessionContext["messages"][number]

function estimatePart(part: Message["content"][number], estimate: typeof estimateTokens) {
  if ("text" in part && typeof part.text === "string") return estimate(part.text)
  if (part.type === "tool-call") return estimate(part.name + JSON.stringify(part.input))
  if (part.type === "tool-result") {
    const result = part.result
    return estimate(
      result && typeof result === "object" && "type" in result && result.type === "text" &&
      "value" in result && typeof result.value === "string" ? result.value : JSON.stringify(result),
    )
  }
  return 0
}

/** Retained content after an edited part still belongs to the rebuilt suffix. */
export function tokensAfterPart(message: Message, partIndex: number, estimate = estimateTokens) {
  let tokens = 0
  for (let index = partIndex + 1; index < message.content.length; index++) {
    tokens += estimatePart(message.content[index]!, estimate)
  }
  return tokens
}

// 规范化估算直接复用 recovery/integrity.ts 的过滤谓词（无持久 id 的 user 消息整条排除，
// 带精确 phase-reminder 标记的 text part 排除），与 canonicalHistoryMessage 投影同一口径，
// 避免规则漂移；其余投影差异（cache/metadata/providerMetadata 等非语义字段）本来不参与估算。
// 此处仅影响规划评分与缓存重建预算，哈希/回放仍以 integrity 投影为准。

/** part 之后保留部分的规范化 tokens（被投影滤除的 part 不计）。 */
export function normalizedTokensAfterPart(message: Message, partIndex: number, estimate = estimateTokens) {
  let tokens = 0
  for (let index = partIndex + 1; index < message.content.length; index++) {
    const part = message.content[index]!
    if (!isPhaseReminderPart(part)) tokens += estimatePart(part, estimate)
  }
  return tokens
}

function normalizedEstimateMessage(message: Message, estimate: typeof estimateTokens) {
  return isRequestOnlyUser(message) ? 0 : 4 + normalizedTokensAfterPart(message, -1, estimate)
}

/**
 * 按原始消息下标索引的规范化后缀估算：suffix[i] 为自原始 i 起的规范化视图 tokens，
 * 被滤除消息贡献 0。与 suffixSizes 的原始口径并存：原始口径继续用于上下文门槛总量，
 * 规范化口径供 individual 与 spans 共用同一缓存重建后缀（原始下标不变）。
 */
export function normalizedSuffixSizes(messages: readonly Message[], estimate = estimateTokens) {
  const suffix = new Array<number>(messages.length + 1).fill(0)
  for (let index = messages.length - 1; index >= 0; index--) {
    suffix[index] = suffix[index + 1]! + normalizedEstimateMessage(messages[index]!, estimate)
  }
  return suffix
}

// This provider-independent estimate is separate from billed usage.
function estimateMessage(message: Message) {
  return 4 + tokensAfterPart(message, -1)
}

export function suffixSizes(event: SessionContext) {
  const suffix = new Array<number>(event.messages.length + 1).fill(0)
  for (let index = event.messages.length - 1; index >= 0; index--) {
    suffix[index] = suffix[index + 1]! + estimateMessage(event.messages[index]!)
  }
  return suffix
}

export function contextSize(event: SessionContext, messages: number) {
  return messages +
    event.system.reduce((sum, part) => sum + estimateTokens(part.text), 0) +
    Object.entries(event.tools).reduce((sum, [name, tool]) => (
      sum + estimateTokens(name + tool.description + JSON.stringify(tool.input))
    ), 0)
}
