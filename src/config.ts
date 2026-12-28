import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"

export function readConfig(options: Readonly<Record<string, unknown>>) {
  const integer = (name: string, fallback: number, min: number, max: number) => {
    const value = options[name]
    return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max
      ? value
      : fallback
  }
  const absolute = (name: string) => {
    const value = options[name]
    return typeof value === "string" && isAbsolute(value) ? value : undefined
  }
  const ratio = (name: string) => {
    const value = options[name]
    return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined
  }
  const optionalInteger = (name: string, min: number, max: number) => {
    const value = options[name]
    return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max
      ? value : undefined
  }
  const platformStateRoot = process.platform === "win32"
    ? process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local")
    : join(homedir(), ".local", "state")
  const stateRoot = process.env.XDG_STATE_HOME || platformStateRoot
  return {
    minimumContextTokens: integer("minimumContextTokens", 20_000, 1, 2_000_000),
    // 可选试验项：仅子会话首个执行段且非高压时把 L2 门槛提高到该值；未设置或非法时保持旧行为，
    // 调用处以 max(普通门槛, 该值) 钳制，绝不降低普通门槛。判定细节见 hooks/child-threshold.ts。
    childFirstTurnMinimumContextTokens: optionalInteger("childFirstTurnMinimumContextTokens", 1, 2_000_000),
    minimumSourceTokens: integer("minimumSourceTokens", 1_000, 1, 100_000),
    // 可选 L1 入站改写默认关闭；门槛为正整数估算 token，非法值回退默认值。
    ingress: options.ingress === true,
    ingressMinimumTokens: integer("ingressMinimumTokens", 8_000, 1, 2_000_000),
    protectedToolRounds: integer("protectedToolRounds", 3, 0, 100),
    maxCutsPerCycle: integer("maxCutsPerCycle", 3, 1, 20),
    // 未设置时不限制缓存重建后缀与净省 tokens 的比例，保持旧行为兼容。
    maxCacheRebuildRatio: ratio("maxCacheRebuildRatio"),
    archiveDirectory: absolute("archiveDirectory") ?? join(stateRoot, "opencode-live-compact"),
    archiveMaxBytes: integer("archiveMaxBytes", 256 * 1024 * 1024, 1024, 1024 * 1024 * 1024),
    archiveMaxRecords: integer("archiveMaxRecords", 4096, 1, 65_536),
    archiveRetentionMs: integer("archiveRetentionMs", 7 * 24 * 60 * 60 * 1000, 0, 365 * 24 * 60 * 60 * 1000),
    compactSpans: options.compactSpans !== false,
    dryRun: options.dryRun === true,
    diagnostics: options.diagnostics === true,
    metricsFile: absolute("metricsFile"),
  }
}

export type Config = ReturnType<typeof readConfig>
