import assert from "node:assert/strict"
import { test } from "node:test"
import type { Context } from "@opencode/plugin/promise/plugin"
import type { SessionContext } from "@opencode/plugin/promise/session"
import { readConfig } from "../src/config.ts"
import { shouldSkipForChildFirstTurn } from "../src/hooks/child-threshold.ts"
import { replacementHooks } from "../src/hooks/replacement.ts"
import type { Collector } from "../src/metrics/collector.ts"
import type { History } from "../src/state/reconciliation.ts"
import type { RecoveryStore } from "../src/recovery/store.ts"

const ordinary = 20_000
const trial = 100_000

test("未设置 childFirstTurnMinimumContextTokens 时为 undefined 且不改变旧行为", () => {
  assert.equal(readConfig({}).childFirstTurnMinimumContextTokens, undefined)
  assert.equal(readConfig({ minimumContextTokens: 5_000 }).childFirstTurnMinimumContextTokens, undefined)
})

test("合法配置原样保留含边界值", () => {
  assert.equal(readConfig({ childFirstTurnMinimumContextTokens: trial }).childFirstTurnMinimumContextTokens, trial)
  assert.equal(readConfig({ childFirstTurnMinimumContextTokens: 1 }).childFirstTurnMinimumContextTokens, 1)
  assert.equal(readConfig({ childFirstTurnMinimumContextTokens: 2_000_000 }).childFirstTurnMinimumContextTokens, 2_000_000)
})

test("非法配置一律回退为未设置", () => {
  for (const invalid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "100000", null, true, 2_000_001]) {
    assert.equal(readConfig({ childFirstTurnMinimumContextTokens: invalid }).childFirstTurnMinimumContextTokens,
      undefined, String(invalid))
  }
})

type SessionInfo = Awaited<ReturnType<Context["session"]["get"]>>
type ModelInfo = Awaited<ReturnType<Context["model"]["list"]>>["data"][number]
const hist = (...entries: unknown[]) => entries as unknown as History
const firstHistory = hist({ type: "user" }, { type: "assistant" }, { type: "assistant" })
const sessionInfo = (overrides: Record<string, unknown> = {}): SessionInfo =>
  ({ id: "ses_child", parentID: "ses_parent", ...overrides }) as unknown as SessionInfo
const modelInfo = (limit: Record<string, unknown>): ModelInfo => ({ limit }) as unknown as ModelInfo

async function decide(overrides: {
  contextTokens?: number
  history?: History
  hasBackgroundWork?: boolean
  session?: () => Promise<SessionInfo>
  model?: () => Promise<ModelInfo | undefined>
} = {}) {
  const calls = { lookup: 0, model: 0 }
  const skip = await shouldSkipForChildFirstTurn({
    threshold: trial,
    contextTokens: overrides.contextTokens ?? 50_000,
    history: overrides.history ?? firstHistory,
    hasBackgroundWork: overrides.hasBackgroundWork ?? false,
    sessionID: "ses_child",
    lookupSession: async () => {
      calls.lookup++
      return overrides.session ? overrides.session() : sessionInfo()
    },
    loadModel: async () => {
      calls.model++
      return overrides.model ? overrides.model() : modelInfo({ context: 1_000_000, output: 4096 })
    },
  })
  return { skip, calls }
}

test("上下文恰达或超过提高后门槛时不跳过也不查询", async () => {
  for (const contextTokens of [trial, trial + 1]) {
    const { skip, calls } = await decide({ contextTokens })
    assert.equal(skip, false, String(contextTokens))
    assert.deepEqual(calls, { lookup: 0, model: 0 }, String(contextTokens))
  }
})

test("可靠首轮子会话且非高压时跳过", async () => {
  const { skip, calls } = await decide({})
  assert.equal(skip, true)
  assert.deepEqual(calls, { lookup: 1, model: 1 })
})

test("上下文恰在普通门槛或略低于提高门槛时仍跳过", async () => {
  for (const contextTokens of [ordinary, trial - 1]) {
    const { skip } = await decide({ contextTokens })
    assert.equal(skip, true, String(contextTokens))
  }
})

test("user 之前的切换类条目与同一执行段多个助手步不破坏首轮判定", async () => {
  const history = hist(
    { type: "agent-switched" }, { type: "model-switched" }, { type: "location-switched" },
    { type: "user" }, { type: "assistant" }, { type: "assistant" }, { type: "assistant" }, { type: "assistant" },
  )
  const { skip } = await decide({ history })
  assert.equal(skip, true)
})

const historyFallbacks: Array<[string, History, boolean]> = [
  ["含 compaction 条目（压缩后）", hist({ type: "user" }, { type: "compaction" }, { type: "assistant" }), false],
  ["含 idle 条目（此前执行段已结束）", hist({ type: "user" }, { type: "assistant" }, { type: "idle" }, { type: "assistant" }), false],
  ["含 synthetic（续接或恢复通知）", hist({ type: "user" }, { type: "synthetic" }, { type: "assistant" }), false],
  ["含 shell 条目", hist({ type: "user" }, { type: "shell" }, { type: "assistant" }), false],
  ["含 skill 条目", hist({ type: "user" }, { type: "skill" }, { type: "assistant" }), false],
  ["含 system 条目", hist({ type: "user" }, { type: "system" }, { type: "assistant" }), false],
  ["助手步带 error", hist({ type: "user" }, { type: "assistant", error: { message: "boom" } }), false],
  ["没有 user 条目", hist({ type: "assistant" }), false],
  ["多条 user 条目", hist({ type: "user" }, { type: "assistant" }, { type: "user" }), false],
  ["没有 assistant 条目", hist({ type: "user" }), false],
  ["user 出现在助手步之后", hist({ type: "assistant" }, { type: "user" }), false],
  ["当前 idle 仍有后台工作", firstHistory, true],
]

for (const [label, history, hasBackgroundWork] of historyFallbacks) {
  test(`历史不可靠时保守不跳过：${label}`, async () => {
    const { skip, calls } = await decide({ history, hasBackgroundWork })
    assert.equal(skip, false, label)
    assert.deepEqual(calls, { lookup: 0, model: 0 }, `${label} 不得触发无谓查询`)
  })
}

test("会话查询失败、id 不匹配、非子会话、fork 时保守不跳过且不查模型", async () => {
  const sessions: Array<() => Promise<SessionInfo>> = [
    async () => { throw new Error("lookup failed") },
    async () => sessionInfo({ id: "ses_other" }),
    async () => sessionInfo({ parentID: undefined }),
    async () => sessionInfo({ parentID: null }),
    async () => sessionInfo({ parentID: "" }),
    async () => sessionInfo({ parentID: "ses_child" }),
    async () => sessionInfo({ parentID: 42 }),
    async () => sessionInfo({ fork: { sessionID: "ses_parent", boundary: { type: "before", messageID: "m1" } } }),
  ]
  for (const session of sessions) {
    const { skip, calls } = await decide({ session })
    assert.equal(skip, false)
    assert.deepEqual(calls, { lookup: 1, model: 0 })
  }
})

test("模型缺失、查询失败或窗口未知非法时保守不跳过", async () => {
  const models: Array<() => Promise<ModelInfo | undefined>> = [
    async () => undefined,
    async () => { throw new Error("model list unavailable") },
    async () => modelInfo({ output: 4096 }),
    async () => ({}) as unknown as ModelInfo,
    async () => modelInfo({ context: 0, output: 4096 }),
    async () => modelInfo({ context: -1, output: 4096 }),
    async () => modelInfo({ context: Number.NaN, output: 4096 }),
    async () => modelInfo({ context: Number.POSITIVE_INFINITY, output: 4096 }),
  ]
  for (const model of models) {
    const { skip, calls } = await decide({ model })
    assert.equal(skip, false)
    assert.deepEqual(calls, { lookup: 1, model: 1 })
  }
})

test("模型窗口不大于提高后门槛时不跳过，略大且非高压时跳过", async () => {
  for (const limit of [trial - 1, trial]) {
    const { skip } = await decide({ model: async () => modelInfo({ context: limit, output: 4096 }) })
    assert.equal(skip, false, String(limit))
  }
  const { skip } = await decide({ model: async () => modelInfo({ context: trial + 1, output: 4096 }) })
  assert.equal(skip, true)
})

test("上下文达窗口四分之三时按高压不跳过，略低于该线跳过", async () => {
  const high = await decide({ contextTokens: 90_000, model: async () => modelInfo({ context: 120_000, output: 4096 }) })
  assert.equal(high.skip, false)
  const below = await decide({ contextTokens: 89_999, model: async () => modelInfo({ context: 120_000, output: 4096 }) })
  assert.equal(below.skip, true)
})

test("limit.input 更紧时按输入上限判定高压与小窗口，非法输入上限保守不跳过", async () => {
  const byInput = (contextTokens: number, input: number) => decide({
    contextTokens, model: async () => modelInfo({ context: 1_000_000, input, output: 4096 }),
  })
  assert.equal((await byInput(90_000, 120_000)).skip, false, "输入上限 120000 时 90000 已达高压线")
  assert.equal((await byInput(89_999, 120_000)).skip, true, "输入上限 120000 时略低于高压线仍跳过")
  assert.equal((await byInput(50_000, trial)).skip, false, "输入上限等于门槛按小窗口处理")
  const largerInput = await decide({
    contextTokens: 90_000, model: async () => modelInfo({ context: 120_000, input: 1_000_000, output: 4096 }),
  })
  assert.equal(largerInput.skip, false, "输入上限更大时仍以 context 上限判定")
  for (const input of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    const { skip } = await decide({ model: async () => modelInfo({ context: 1_000_000, input, output: 4096 }) })
    assert.equal(skip, false, String(input))
  }
})

const hookSessionID = "ses_child_hook" as SessionContext["sessionID"]
const hookModel = {
  providerID: "local" as SessionContext["model"]["providerID"],
  id: "fixture" as SessionContext["model"]["id"],
}
const hookAgent = "build" as SessionContext["agent"]

function hookFixture(options: {
  configured?: number | null
  inputTokens?: number
  parentID?: string | undefined
  forked?: boolean
  getThrows?: boolean
  modelLimit?: number | undefined
  modelInputLimit?: number | undefined
  modelThrows?: boolean
  historyExtra?: unknown[]
  background?: unknown[]
} = {}) {
  const bigText = ["Read file src/big.ts, lines 1-180", ...Array.from({ length: 180 }, (_, i) =>
    `${i + 1}: ${"x".repeat(120)}`)].join("\n")
  const messages: SessionContext["messages"] = [
    { role: "user", id: "msg_requirement", content: [{ type: "text", text: "Keep this requirement exactly." }] },
    { role: "assistant", id: "msg_big", content: [{ type: "tool-call", id: "call_big", name: "read", input: { path: "src/big.ts" } }] },
    { role: "tool", content: [{ type: "tool-result", id: "call_big", name: "read", result: { type: "text", value: bigText } }] },
    { role: "assistant", id: "msg_recent", content: [{ type: "tool-call", id: "call_recent", name: "read", input: { path: "src/recent.ts" } }] },
    { role: "tool", content: [{ type: "tool-result", id: "call_recent", name: "read", result: { type: "text", value: "recent result" } }] },
  ]
  const toolRound = (id: string, text: string) => ({
    type: "assistant", id: `msg_${id}`, model: hookModel, agent: hookAgent,
    content: [{ type: "tool", id: `call_${id}`, name: "read", time: { created: 1, completed: 2 },
      state: { status: "completed", input: { path: `src/${id}.ts` }, metadata: { truncated: false },
        content: [{ type: "text", text }] } }],
  })
  const final = {
    type: "assistant", id: "msg_finished", model: hookModel, agent: hookAgent,
    content: [{ type: "text", text: "The turn finished." }],
    tokens: { input: options.inputTokens ?? 30_000, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
  }
  const history = [
    { type: "user", id: "msg_requirement", text: "Keep this requirement exactly." },
    toolRound("big", bigText),
    toolRound("recent", "recent result"),
    ...(options.historyExtra ?? []),
    final,
  ] as unknown as History
  const calls = { get: 0, model: 0 }
  const storage = new Map<string, unknown>()
  const queued: string[] = []
  const archives = new Map<string, unknown>()
  const measurements: Parameters<Collector["report"]>[1][] = []
  const ctx = {
    agent: { get: async () => ({}) },
    model: { list: async () => {
      calls.model++
      if (options.modelThrows) throw new Error("model list unavailable")
      return { data: [{ id: hookModel.id, providerID: hookModel.providerID,
        limit: { context: options.modelLimit, input: options.modelInputLimit, output: 4096 } }] }
    } },
    storage: {
      get: async (key: string) => storage.get(key),
      set: async (key: string, value: unknown) => { storage.set(key, value) },
      remove: async (key: string) => { storage.delete(key) },
    },
    session: {
      context: async () => history,
      get: async () => {
        calls.get++
        if (options.getThrows) throw new Error("session lookup unavailable")
        return { id: hookSessionID, parentID: "parentID" in options ? options.parentID : "ses_parent",
          ...(options.forked ? { fork: { sessionID: "ses_parent", boundary: { type: "before", messageID: "msg_requirement" } } } : {}) }
      },
      compact: async ({ id }: { id: string }) => { queued.push(id) },
    },
  } as unknown as Context
  const store = {
    preserveBatch: async (inputs: readonly Record<string, unknown>[]) => {
      for (const input of inputs) archives.set(String(input.reference), { ...input, active: true })
      return true
    },
    getBatch: async () => [],
  } as unknown as RecoveryStore
  const metrics: Collector = { report: (_sessionID, measurement) => { measurements.push(measurement) }, flush: async () => {} }
  const configured = options.configured === undefined ? trial : options.configured
  const hooks = replacementHooks(ctx, readConfig({
    protectedToolRounds: 1, compactSpans: false, maxCutsPerCycle: 1,
    ...(configured === null ? {} : { childFirstTurnMinimumContextTokens: configured }),
  }), store, metrics)
  const request: SessionContext = {
    sessionID: hookSessionID, agent: hookAgent, model: hookModel, system: [], tools: {}, options: {}, messages,
  }
  return { hooks, request, calls, queued, archives, measurements }
}

async function runIdle(f: ReturnType<typeof hookFixture>, background: unknown[] = []) {
  f.hooks.context(f.request)
  await f.hooks.idle({ sessionID: hookSessionID, background } as Parameters<typeof f.hooks.idle>[0])
}

test("子会话首轮低于试验门槛时以可诊断原因跳过且不排队", async () => {
  const f = hookFixture({ modelLimit: 1_000_000 })
  await runIdle(f)
  assert.equal(f.queued.length, 0)
  assert.equal(f.archives.size, 0)
  assert.deepEqual(f.calls, { get: 1, model: 1 })
  const decision = f.measurements.findLast(value => value.event === "planning")
  assert.ok(decision?.event === "planning")
  assert.equal(decision.reason, "below-child-first-turn-threshold")
  assert.equal(decision.counts?.childFirstTurnThreshold, trial)
  assert.equal(decision.counts?.contextTokens, 30_010)
})

test("上下文达到试验门槛时直接规划且不做多余查询", async () => {
  const f = hookFixture({ inputTokens: 99_990, modelLimit: 1_000_000 })
  await runIdle(f)
  assert.equal(f.queued.length, 1)
  assert.deepEqual(f.calls, { get: 0, model: 0 })
})

test("未设置试验门槛时保持旧行为且即使查询会失败也不调用", async () => {
  const f = hookFixture({ configured: null, getThrows: true, modelThrows: true })
  await runIdle(f)
  assert.equal(f.queued.length, 1)
  assert.deepEqual(f.calls, { get: 0, model: 0 })
})

test("试验门槛不高于普通门槛时保持旧行为且不查询", async () => {
  const f = hookFixture({ configured: 10_000, getThrows: true, modelThrows: true })
  await runIdle(f)
  assert.equal(f.queued.length, 1)
  assert.deepEqual(f.calls, { get: 0, model: 0 })
})

test("普通门槛未达到时在试验判定前跳过且不查询", async () => {
  const f = hookFixture({ inputTokens: 10_000, modelLimit: 1_000_000 })
  await runIdle(f)
  assert.equal(f.queued.length, 0)
  assert.deepEqual(f.calls, { get: 0, model: 0 })
  const decision = f.measurements.findLast(value => value.event === "planning")
  assert.ok(decision?.event === "planning")
  assert.equal(decision.reason, "below-context-threshold")
})

test("非子会话、fork、查询失败与历史含 compaction 时均走旧门槛", async () => {
  const root = hookFixture({ parentID: undefined, modelLimit: 1_000_000 })
  await runIdle(root)
  assert.equal(root.queued.length, 1)
  assert.deepEqual(root.calls, { get: 1, model: 0 })

  const forked = hookFixture({ forked: true, modelLimit: 1_000_000 })
  await runIdle(forked)
  assert.equal(forked.queued.length, 1)
  assert.deepEqual(forked.calls, { get: 1, model: 0 })

  const failing = hookFixture({ getThrows: true, modelLimit: 1_000_000 })
  await runIdle(failing)
  assert.equal(failing.queued.length, 1)
  assert.deepEqual(failing.calls, { get: 1, model: 0 })

  const compacted = hookFixture({
    modelLimit: 1_000_000,
    historyExtra: [{ id: "msg_compaction", type: "compaction", status: "completed", model: hookModel }],
  })
  await runIdle(compacted)
  assert.equal(compacted.queued.length, 1)
  assert.deepEqual(compacted.calls, { get: 0, model: 0 })
})

test("模型小窗口、窗口未知与高压时均走旧门槛", async () => {
  const small = hookFixture({ modelLimit: 90_000 })
  await runIdle(small)
  assert.equal(small.queued.length, 1)
  assert.deepEqual(small.calls, { get: 1, model: 1 })

  const unknown = hookFixture({})
  await runIdle(unknown)
  assert.equal(unknown.queued.length, 1)
  assert.deepEqual(unknown.calls, { get: 1, model: 1 })

  const pressure = hookFixture({ inputTokens: 90_000, modelLimit: 120_000 })
  await runIdle(pressure)
  assert.equal(pressure.queued.length, 1)
  assert.deepEqual(pressure.calls, { get: 1, model: 1 })

  const tightInput = hookFixture({ inputTokens: 90_000, modelLimit: 1_000_000, modelInputLimit: 120_000 })
  await runIdle(tightInput)
  assert.equal(tightInput.queued.length, 1, "limit.input 更紧时按输入上限走旧门槛")
  assert.deepEqual(tightInput.calls, { get: 1, model: 1 })

  const tightInputStillSkips = hookFixture({ modelLimit: 1_000_000, modelInputLimit: 120_000 })
  await runIdle(tightInputStillSkips)
  assert.equal(tightInputStillSkips.queued.length, 0, "输入上限下非高压时仍提高门槛")
  assert.deepEqual(tightInputStillSkips.calls, { get: 1, model: 1 })
})

test("idle 仍有后台工作时走旧门槛且不查询", async () => {
  const f = hookFixture({ modelLimit: 1_000_000 })
  await runIdle(f, [{ kind: "shell", sessionID: hookSessionID, shellID: "shell1", command: "ls" }])
  assert.equal(f.queued.length, 1)
  assert.deepEqual(f.calls, { get: 0, model: 0 })
})
