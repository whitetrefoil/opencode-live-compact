import assert from "node:assert/strict"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import type { Context } from "@opencode/plugin/promise/plugin"
import type { SessionCompaction, SessionContext } from "@opencode/plugin/promise/session"
import { readConfig } from "../src/config.ts"
import { pendingKey, replacementHooks } from "../src/hooks/replacement.ts"
import type { Collector } from "../src/metrics/collector.ts"
import { RecoveryStore } from "../src/recovery/store.ts"

const sessionID = "ses_replacement_ownership" as SessionCompaction["sessionID"]
const model: SessionCompaction["model"] = {
  providerID: "local" as SessionCompaction["model"]["providerID"],
  id: "fixture" as SessionCompaction["model"]["id"],
}

function fixture(options: {
  storageFailures?: number
  historyFailures?: number
  archiveThrows?: boolean
  owned?: boolean
  missingPlan?: boolean
} = {}) {
  const calls = { storage: 0, history: 0, archive: 0 }
  const measurements: Parameters<Collector["report"]>[1][] = []
  const plan = { id: "msg_own_compaction", model, turn: "msg_completed", prefixHash: "unused",
    references: ["lc1_" + "a".repeat(32)], rounds: [], prose: [], saved: 1_500, suffix: 100, planningMs: 1 }
  const ctx = {
    storage: { get: async (key: string) => {
      assert.equal(key, pendingKey(sessionID))
      if (++calls.storage <= (options.storageFailures ?? 0)) throw new Error("Pending storage temporarily unavailable")
      return options.missingPlan ? undefined : plan
    } },
    session: { context: async (input: { sessionID: string }) => {
      assert.equal(input.sessionID, sessionID)
      if (++calls.history <= (options.historyFailures ?? 0)) throw new Error("Host history temporarily unavailable")
      return [
        { id: plan.turn, type: "assistant", model, content: [] },
        { id: options.owned === false ? "msg_native_compaction" : plan.id, type: "compaction", status: "running" },
      ]
    } },
  } as unknown as Context
  const store = { getBatch: async (caller: string, references: readonly string[]) => references.map(reference => {
    assert.equal(caller, sessionID)
    assert.equal(reference, plan.references[0])
    calls.archive++
    if (options.archiveThrows) throw new Error("Archive unavailable after admission")
    // A missing original must preserve the full view, even for a confirmed local operation.
    return undefined
  }) } as unknown as RecoveryStore
  const metrics: Collector = { report: (_sessionID, measurement) => { measurements.push(measurement) }, flush: async () => {} }
  const hooks = replacementHooks(ctx, readConfig({}), store, metrics)
  const event: SessionCompaction = { sessionID, agent: "build" as SessionCompaction["agent"], model, system: [], tools: {}, options: {}, messages: [
    { role: "user", id: "msg_requirement", content: [{ type: "text", text: "Preserve this requirement exactly." }] },
    { role: "assistant", id: plan.turn, content: [{ type: "text", text: "The completed response." }] },
  ] }
  return { hooks, event, calls, measurements }
}

function fullReplay(event: SessionCompaction, original: string) {
  assert.equal(JSON.stringify(event.messages), original, "the hook must not mutate the incoming view")
  assert.ok(event.result, "a supplied result lets the host skip its model summary request")
  assert.equal(event.result.metadata?.liveCompact, "replacement-noop")
  assert.deepEqual(event.result.native?.messages, event.messages)
}

test("confirmed ownership uses one storage/history read and preserves unavailable originals", async () => {
  const { hooks, event, calls, measurements } = fixture()
  const original = JSON.stringify(event.messages)
  await hooks.compaction(event)
  fullReplay(event, original)
  assert.deepEqual(calls, { storage: 1, history: 1, archive: 1 })
  assert.deepEqual(measurements, [{ event: "fallback", operation: "replacement-archive-unavailable" }])
})

test("one transient history failure still produces an owned full replay without a model summary", async () => {
  const { hooks, event, calls, measurements } = fixture({ historyFailures: 1 })
  const original = JSON.stringify(event.messages)
  await hooks.compaction(event)
  fullReplay(event, original)
  assert.deepEqual(calls, { storage: 2, history: 2, archive: 1 })
  assert.deepEqual(measurements, [{ event: "fallback", operation: "replacement-archive-unavailable" }])
})

test("one transient pending-storage failure recovers a saved plan before preserving the full view", async () => {
  const { hooks, event, calls, measurements } = fixture({ storageFailures: 1 })
  const original = JSON.stringify(event.messages)
  await hooks.compaction(event)
  fullReplay(event, original)
  assert.deepEqual(calls, { storage: 2, history: 1, archive: 1 })
  assert.deepEqual(measurements, [{ event: "fallback", operation: "replacement-archive-unavailable" }])
})

test("an archive exception after confirmed ownership keeps the full local replay", async () => {
  const { hooks, event, calls, measurements } = fixture({ archiveThrows: true })
  const original = JSON.stringify(event.messages)
  await hooks.compaction(event)
  fullReplay(event, original)
  assert.deepEqual(calls, { storage: 1, history: 1, archive: 1 })
  assert.deepEqual(measurements, [{ event: "fallback", operation: "replacement-window" }])
})

for (const dependency of ["storage", "history"] as const) {
  test(`persistent ${dependency} failure stops after two attempts and leaves native compaction untouched`, async () => {
    const { hooks, event, calls, measurements } = fixture({ [`${dependency}Failures`]: Infinity })
    const original = JSON.stringify(event.messages)
    await hooks.compaction(event)
    assert.equal(event.result, undefined, "an unverified pending plan cannot claim a native compaction")
    assert.equal(JSON.stringify(event.messages), original)
    assert.equal(calls[dependency], 2)
    assert.equal(calls.archive, 0)
    assert.deepEqual(measurements, [{ event: "fallback", operation: "compaction-ownership-unavailable" }])
  })
}

test("a foreign running compaction is not claimed, including after a transient history failure", async () => {
  const { hooks, event, calls, measurements } = fixture({ owned: false, historyFailures: 1 })
  const original = JSON.stringify(event.messages)
  await hooks.compaction(event)
  assert.equal(event.result, undefined)
  assert.equal(JSON.stringify(event.messages), original)
  assert.deepEqual(calls, { storage: 2, history: 2, archive: 0 })
  assert.deepEqual(measurements, [])
})

test("missing plans and an existing hook result do not trigger extra ownership reads", async () => {
  const missing = fixture({ missingPlan: true })
  await missing.hooks.compaction(missing.event)
  assert.equal(missing.event.result, undefined)
  assert.deepEqual(missing.calls, { storage: 1, history: 0, archive: 0 })
  const supplied = fixture()
  const result = { summary: "Another plugin already handled this compaction." }
  supplied.event.result = result
  await supplied.hooks.compaction(supplied.event)
  assert.equal(supplied.event.result, result)
  assert.deepEqual(supplied.calls, { storage: 0, history: 0, archive: 0 })
})

type History = Awaited<ReturnType<Context["session"]["context"]>>

async function idleFixture(t: TestContext, options: { storageFails?: boolean; compactFails?: boolean } = {}) {
  const temp = await realpath(tmpdir())
  const directory = await mkdtemp(join(temp, "live-compact-replacement-failure-"))
  const store = new RecoveryStore({ directory, maxBytes: 1_000_000 })
  t.after(async () => {
    await store.close()
    await rm(directory, { recursive: true, force: true })
  })
  const bigText = ["Read file src/big.ts, lines 1-180", ...Array.from({ length: 180 }, (_, i) => `${i + 1}: ${"x".repeat(120)}`)].join("\n")
  const messages: SessionContext["messages"] = [
    { role: "user", id: "msg_requirement", content: [{ type: "text", text: "Keep this requirement exactly." }] },
    { role: "assistant", id: "msg_big", content: [{ type: "tool-call", id: "call_big", name: "read", input: { path: "src/big.ts" } }] },
    { role: "tool", content: [{ type: "tool-result", id: "call_big", name: "read", result: { type: "text", value: bigText } }] },
    { role: "assistant", id: "msg_recent", content: [{ type: "tool-call", id: "call_recent", name: "read", input: { path: "src/recent.ts" } }] },
    { role: "tool", content: [{ type: "tool-result", id: "call_recent", name: "read", result: { type: "text", value: "recent result" } }] },
  ]
  let history = [
    { type: "assistant", id: "msg_big", model, agent: "build", content: [{ type: "tool", id: "call_big", name: "read",
      time: { created: 1, completed: 2 }, state: { status: "completed", input: { path: "src/big.ts" }, metadata: { truncated: false },
        content: [{ type: "text", text: bigText }] } }] },
    { type: "assistant", id: "msg_recent", model, agent: "build", content: [{ type: "tool", id: "call_recent", name: "read",
      time: { created: 1, completed: 2 }, state: { status: "completed", input: { path: "src/recent.ts" }, metadata: { truncated: false },
        content: [{ type: "text", text: "recent result" }] } }] },
    { type: "assistant", id: "msg_finished", model, agent: "build", content: [{ type: "text", text: "The turn finished." }],
      tokens: { input: 30_000, output: 10, reasoning: 0, cache: { read: 0, write: 0 } } },
  ] as unknown as History
  const storage = new Map<string, unknown>()
  const queued: string[] = []
  const measurements: Parameters<Collector["report"]>[1][] = []
  const ctx = {
    agent: { get: async () => ({}) },
    storage: {
      get: async (key: string) => storage.get(key),
      set: async (key: string, value: unknown) => {
        if (options.storageFails) throw new Error("Pending state write failed")
        storage.set(key, value)
      },
      remove: async (key: string) => { storage.delete(key) },
    },
    session: {
      context: async () => history,
      compact: async ({ id }: { id: string }) => {
        if (options.compactFails) throw new Error("Compaction queue failed")
        queued.push(id)
      },
    },
  } as unknown as Context
  const metrics: Collector = { report: (_sessionID, measurement) => { measurements.push(measurement) }, flush: async () => {} }
  const hooks = replacementHooks(ctx, readConfig({ protectedToolRounds: 1, compactSpans: false, maxCutsPerCycle: 1 }), store, metrics)
  const request: SessionContext = { sessionID, agent: "build" as SessionContext["agent"], model, system: [], tools: {}, options: {}, messages }
  const appendHistory = (...entries: unknown[]) => { history = [...history, ...entries] as unknown as History }
  return { hooks, store, request, messages, storage, queued, measurements, history: () => history, appendHistory }
}

test("状态写失败时回收本次待提交归档且不保留计划", async t => {
  const f = await idleFixture(t, { storageFails: true })
  f.hooks.context(f.request)
  await f.hooks.idle({ sessionID, background: [] })
  const records = await f.store.list(sessionID)
  assert.equal(records.length, 1)
  assert.equal(records[0]?.active, false, "归档应退役为可回收状态")
  assert.equal(f.storage.size, 0)
  assert.equal(f.queued.length, 0)
  assert.ok(f.measurements.some(value => value.event === "fallback" && value.operation === "replacement-admission"))
})

test("排队失败时释放归档但保留计划以应对可能已入队的迟到事件", async t => {
  const f = await idleFixture(t, { compactFails: true })
  f.hooks.context(f.request)
  await f.hooks.idle({ sessionID, background: [] })
  const records = await f.store.list(sessionID)
  assert.equal(records.length, 1)
  assert.equal(records[0]?.active, false)
  const plan = f.storage.get(pendingKey(sessionID)) as { id: string } | undefined
  assert.ok(plan, "排队结果不确定时应保留计划")
  f.appendHistory({ id: plan.id, type: "compaction", status: "running" })
  const event = { ...f.request } as SessionCompaction
  const before = JSON.stringify(event.messages)
  await f.hooks.compaction(event)
  assert.equal(JSON.stringify(event.messages), before)
  assert.equal(event.result?.metadata?.liveCompact, "replacement-noop")
  assert.equal(event.result?.metadata?.liveCompactInputID, plan.id)
  assert.ok(f.measurements.some(value => value.event === "fallback" && value.operation === "replacement-archive-unavailable"))
})

test("确定未应用的窗口退役本次归档并输出全量回放", async t => {
  const f = await idleFixture(t)
  f.hooks.context(f.request)
  await f.hooks.idle({ sessionID, background: [] })
  assert.equal(f.queued.length, 1)
  const planId = f.queued[0]!
  f.appendHistory({ id: planId, type: "compaction", status: "running" },
    { type: "assistant", id: "msg_other", model, agent: "build", content: [{ type: "text", text: "Another turn finished." }] })
  const event = { ...f.request } as SessionCompaction
  const before = JSON.stringify(event.messages)
  await f.hooks.compaction(event)
  assert.equal(JSON.stringify(event.messages), before)
  assert.equal(event.result?.metadata?.liveCompact, "replacement-noop")
  assert.deepEqual(event.result?.native?.messages, event.messages)
  assert.equal((await f.store.list(sessionID))[0]?.active, false)
  assert.ok(f.measurements.some(value => value.event === "fallback" && value.operation === "replacement-context-changed"))
})

test("成功应用后提交归档，后续释放计划不会误退役已提交记录", async t => {
  const f = await idleFixture(t)
  f.hooks.context(f.request)
  await f.hooks.idle({ sessionID, background: [] })
  assert.equal(f.queued.length, 1)
  const planId = f.queued[0]!
  assert.equal((await f.store.list(sessionID))[0]?.active, true)
  f.appendHistory({ id: planId, type: "compaction", status: "running" })
  const event = { ...f.request } as SessionCompaction
  await f.hooks.compaction(event)
  assert.equal(event.result?.metadata?.liveCompact, "replacement-v1")
  assert.notEqual(JSON.stringify(event.result?.native?.messages), JSON.stringify(f.request.messages))
  assert.equal((await f.store.list(sessionID))[0]?.active, true)
  await f.store.releasePlan(planId)
  assert.equal((await f.store.list(sessionID))[0]?.active, true, "已提交记录必须保持活跃")
})

test("迟到计划不能提交已被其他计划复用的归档，失败时全量回放", async t => {
  const f = await idleFixture(t)
  f.hooks.context(f.request)
  await f.hooks.idle({ sessionID, background: [] })
  assert.equal(f.queued.length, 1)
  const planId = f.queued[0]!
  const [listed] = await f.store.list(sessionID)
  assert.ok(listed)
  const record = await f.store.get(sessionID, listed.reference)
  assert.ok(record)
  await f.store.releasePlan(planId)
  assert.equal((await f.store.get(sessionID, record.reference))?.active, false)
  assert.equal(await f.store.preserveBatch([{
    identity: record.identity, reference: record.reference, sourceHash: record.sourceHash,
    checkpoint: record.checkpoint, original: record.original,
  }], "plan-b"), true)
  assert.equal((await f.store.get(sessionID, record.reference))?.active, true)
  f.appendHistory({ id: planId, type: "compaction", status: "running" })
  const event = { ...f.request } as SessionCompaction
  const before = JSON.stringify(event.messages)
  await f.hooks.compaction(event)
  assert.equal(JSON.stringify(event.messages), before)
  assert.equal(event.result?.metadata?.liveCompact, "replacement-noop", "归属校验失败必须全量回放")
  assert.deepEqual(event.result?.native?.messages, event.messages)
  assert.equal((await f.store.get(sessionID, record.reference))?.active, true, "B 的待提交记录保持活跃")
  assert.ok(f.measurements.some(value => value.event === "fallback" && value.operation === "replacement-window"))
  await f.store.releasePlan("plan-b")
  assert.equal((await f.store.get(sessionID, record.reference))?.active, false)
})
