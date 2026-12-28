import type { Context } from "@opencode/plugin/promise/plugin"
import type { History } from "../state/reconciliation.ts"

type SessionInfo = Awaited<ReturnType<Context["session"]["get"]>>
type ModelInfo = Awaited<ReturnType<Context["model"]["list"]>>["data"][number]

const switchTypes = new Set(["agent-switched", "model-switched", "location-switched"])

/**
 * 是否应因子会话首轮试验门槛跳过本次 L2 规划。调用方须已保证配置高于普通门槛；
 * 任一条件无法可靠确认（查询失败、非子会话、非首轮、窗口未知/过小/高压）返回 false，
 * 沿用普通门槛。历史条件：恰一条初始 user 后跟助手步，无此前 idle/compaction/
 * synthetic 等其他条目，助手步无 error，且当前 idle 无后台工作。
 */
export async function shouldSkipForChildFirstTurn(input: {
  readonly threshold: number
  readonly contextTokens: number
  readonly history: History
  readonly hasBackgroundWork: boolean
  readonly sessionID: string
  readonly lookupSession: () => Promise<SessionInfo>
  readonly loadModel: () => Promise<ModelInfo | undefined>
}): Promise<boolean> {
  if (input.contextTokens >= input.threshold || input.hasBackgroundWork) return false

  let firstUser = -1
  let firstAssistant = -1
  for (const [index, entry] of input.history.entries()) {
    if (entry.type === "assistant") {
      if (entry.error) return false
      if (firstAssistant < 0) firstAssistant = index
    } else if (entry.type === "user") {
      if (firstUser >= 0) return false
      firstUser = index
    } else if (!switchTypes.has(entry.type)) return false
  }
  if (firstUser < 0 || firstAssistant < firstUser) return false

  let session: SessionInfo
  try {
    session = await input.lookupSession()
  } catch {
    return false
  }
  if (!session || session.id !== input.sessionID || typeof session.parentID !== "string" ||
      session.parentID === "" || session.parentID === input.sessionID || session.fork) return false

  let model: ModelInfo | undefined
  try {
    model = await input.loadModel()
  } catch {
    return false
  }
  const contextLimit = model?.limit?.context
  const inputLimit = model?.limit?.input
  if (!contextLimit || contextLimit <= 0 || !Number.isFinite(contextLimit)) return false
  if (inputLimit !== undefined && (!Number.isFinite(inputLimit) || inputLimit <= 0)) return false
  // 输入上限存在时以更紧的正上限为准；窗口不高于门槛或上下文达窗口 75% 均不延后。
  const windowSize = inputLimit === undefined ? contextLimit : Math.min(contextLimit, inputLimit)
  return windowSize > input.threshold && input.contextTokens * 4 < windowSize * 3
}
