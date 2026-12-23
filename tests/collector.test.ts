import assert from "node:assert/strict"
import { test } from "node:test"
import { createCollector } from "../src/metrics/collector.ts"
import { readConfig } from "../src/config.ts"

const zeroTotals = {
  batches: 0, count: 0, estimatedSavedTokens: 0, estimatedCacheSuffixTokens: 0, totalEstimatedSavedTokens: 0,
  ingressCount: 0, ingressEstimatedSavedTokens: 0,
  recallSuccess: 0, recallFailure: 0, searchSuccess: 0, searchFailure: 0,
  skipReasons: {},
}

test("default status explains skips without diagnostics or repeated log spam", async t => {
  const lines: string[] = []
  t.mock.method(console, "error", (line: string) => lines.push(line))
  const collector = createCollector(readConfig({}))
  const skipped = { event: "planning", reason: "below-context-threshold", durationMs: 1 } as const
  collector.report("session-a", skipped)
  collector.report("session-a", skipped)
  assert.equal(lines.length, 1)
  assert.match(lines[0]!, /INFO.*below-context-threshold/)
  assert.deepEqual(collector.status("session-a"), { last: skipped, planning: skipped,
    totals: { ...zeroTotals, skipReasons: { "below-context-threshold": 2 } } })
  assert.deepEqual(collector.status("session-b"), { state: "waiting-for-completed-turn", totals: zeroTotals })
  collector.report("session-a", { event: "planning", reason: "archive-unavailable", durationMs: 2 })
  assert.match(lines.at(-1)!, /WARN.*archive-unavailable/)
  collector.report("session-a", { event: "fallback", operation: "replacement-prefix-changed" })
  assert.match(lines.at(-1)!, /WARN.*replacement-prefix-changed/)
  assert.deepEqual(collector.status("session-a").totals.skipReasons,
    { "below-context-threshold": 2, "archive-unavailable": 1 })
  await collector.flush()
})

test("status cache is bounded and context diagnostics do not hide the planning reason", t => {
  t.mock.method(console, "error", () => {})
  const collector = createCollector(readConfig({}))
  for (let i = 0; i < 130; i++) collector.report(`session-${i}`, { event: "planning", reason: "no-eligible-history", durationMs: 0 })
  assert.deepEqual(collector.status("session-0"), { state: "waiting-for-completed-turn", totals: zeroTotals })
  const before = collector.status("session-129")
  collector.report("session-129", { event: "context", messageCount: 10, durationMs: 1 })
  assert.deepEqual(collector.status("session-129"), before)
})

test("累计实际压缩批次并排除 dryRun、仅规划和上下文事件", t => {
  t.mock.method(console, "error", () => {})
  const collector = createCollector(readConfig({}))
  const base = { event: "replacement", durationMs: 5, estimatedSavedTokens: 1200, estimatedCacheSuffixTokens: 500, dryRun: false } as const
  collector.report("session-a", { ...base, count: 2 })
  collector.report("session-a", { ...base, count: 1, estimatedSavedTokens: 1000, estimatedCacheSuffixTokens: 200 })
  collector.report("session-a", { ...base, count: 9, estimatedSavedTokens: 9999, estimatedCacheSuffixTokens: 9999, dryRun: true })
  collector.report("session-a", { event: "cut", count: 5, durationMs: 1, estimatedSavedTokens: 3000, estimatedCacheSuffixTokens: 800, dryRun: false })
  collector.report("session-a", { event: "planning", reason: "admitted", durationMs: 1 })
  collector.report("session-a", { event: "planning", reason: "below-context-threshold", durationMs: 1 })
  collector.report("session-a", { event: "context", messageCount: 12, durationMs: 1 })
  assert.deepEqual(collector.status("session-a").totals, {
    batches: 2, count: 3, estimatedSavedTokens: 2200, estimatedCacheSuffixTokens: 700, totalEstimatedSavedTokens: 2200,
    ingressCount: 0, ingressEstimatedSavedTokens: 0,
    recallSuccess: 0, recallFailure: 0, searchSuccess: 0, searchFailure: 0,
    skipReasons: { "below-context-threshold": 1 },
  })
})

test("分别累计 L1 入站、检索与召回且 L1 不计入缓存重建后缀", () => {
  const collector = createCollector(readConfig({}))
  collector.report("session-a", { event: "replacement", count: 1, durationMs: 1, estimatedSavedTokens: 1200, estimatedCacheSuffixTokens: 500, dryRun: false })
  collector.report("session-a", { event: "ingress", estimatedSavedTokens: 400 })
  collector.report("session-a", { event: "ingress", estimatedSavedTokens: 600 })
  collector.report("session-a", { event: "recall", success: true })
  collector.report("session-a", { event: "recall", success: false })
  collector.report("session-a", { event: "recall", success: true })
  collector.report("session-a", { event: "search", success: true })
  collector.report("session-a", { event: "search", success: false })
  collector.report("session-b", { event: "search", success: true })
  assert.deepEqual(collector.status("session-a").totals, {
    batches: 1, count: 1, estimatedSavedTokens: 1200, estimatedCacheSuffixTokens: 500, totalEstimatedSavedTokens: 2200,
    ingressCount: 2, ingressEstimatedSavedTokens: 1000,
    recallSuccess: 2, recallFailure: 1, searchSuccess: 1, searchFailure: 1,
    skipReasons: {},
  })
  assert.deepEqual(collector.status("session-b").totals, { ...zeroTotals, searchSuccess: 1 })
})

test("累计 totals 按会话隔离并随 128 会话上限淘汰", () => {
  const collector = createCollector(readConfig({}))
  const replacement = (count: number) => ({
    event: "replacement", count, durationMs: 1, estimatedSavedTokens: 100, estimatedCacheSuffixTokens: 10, dryRun: false,
  }) as const
  for (let i = 0; i < 130; i++) collector.report(`session-${i}`, replacement(i + 1))
  assert.deepEqual(collector.status("session-0"), { state: "waiting-for-completed-turn", totals: zeroTotals })
  assert.equal(collector.status("session-2").totals.batches, 1)
  assert.equal(collector.status("session-2").totals.count, 3)
  assert.equal(collector.status("session-129").totals.batches, 1)
  assert.equal(collector.status("session-129").totals.count, 130)
})
