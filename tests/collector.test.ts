import assert from "node:assert/strict"
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { createCollector } from "../src/metrics/collector.ts"
import { archiveKeyForReference, codePointLength } from "../src/metrics/archive-key.ts"
import { recoveryReference } from "../src/recovery/integrity.ts"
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

test("archiveKey 由引用无状态派生且码点计数区分 UTF-16 单元与字节", () => {
  const reference = recoveryReference(
    { sessionID: "session-a", messageID: "msg", partID: "part", callID: "call-secret", tool: "read" },
    "0".repeat(64),
  )
  const key = archiveKeyForReference(reference)
  assert.match(key!, /^[0-9a-f]{32}$/)
  assert.equal(archiveKeyForReference(reference), key, "同引用跨重启重复派生应一致（无状态）")
  assert.notEqual(key, reference.slice("lc1_".length), "不得直接使用原引用摘要部分")
  assert.equal(JSON.stringify({ key }).includes(reference), false)
  const other = recoveryReference(
    { sessionID: "session-a", messageID: "msg", partID: "part", callID: "call-other", tool: "read" },
    "0".repeat(64),
  )
  assert.notEqual(archiveKeyForReference(other), key)
  for (const invalid of ["", "lc1_xyz", reference.toUpperCase(), ` ${reference}`, reference.slice(4), 42, null, undefined]) {
    assert.equal(archiveKeyForReference(invalid), undefined, JSON.stringify(invalid))
  }
  // "a" + emoji(1 码点/2 单元/4 字节) + 漢(1/1/3) + e+组合重音(2 码点) = 5 码点
  const text = "a🙂漢é"
  assert.equal(codePointLength(text), 5)
  assert.equal(codePointLength("🙂"), 1)
  assert.equal(codePointLength(""), 0)
  assert.equal(codePointLength("\uD83D"), 1, "孤立代理项按单个码点计，与 recall 的迭代口径一致")
})

test("collector 净化 ingress/recall：合法新字段保留、敏感与非法字段不进入状态或日志行", t => {
  const lines: string[] = []
  t.mock.method(console, "error", (line: string) => lines.push(line))
  const collector = createCollector(readConfig({ diagnostics: true }))
  const archiveKey = "0123456789abcdef0123456789abcdef"
  const last = () => {
    const status = collector.status("session-a")
    if (!("last" in status)) assert.fail("应已有最近一次指标状态")
    return status.last
  }

  collector.report("session-a", {
    event: "ingress", estimatedSavedTokens: 400, archiveKey, tool: "read",
    originalChars: 123, previewChars: 45,
  })
  assert.deepEqual(last(), {
    event: "ingress", estimatedSavedTokens: 400, archiveKey, tool: "read", originalChars: 123, previewChars: 45,
  })

  collector.report("session-a", {
    event: "recall", success: true, archiveKey, offset: 30, returnedChars: 20,
    totalChars: 123, hasMore: true, queryMode: false,
  })
  assert.deepEqual(last(), {
    event: "recall", success: true, archiveKey, offset: 30, returnedChars: 20,
    totalChars: 123, hasMore: true, queryMode: false,
  })
  assert.equal(collector.status("session-a").totals.recallSuccess, 1)
  assert.equal(collector.status("session-a").totals.ingressCount, 1)

  // 失败行只保留 success、queryMode 与合法摘要；旧行为（无新字段）继续兼容。
  collector.report("session-a", { event: "recall", success: false, archiveKey, queryMode: true })
  assert.deepEqual(last(), { event: "recall", success: false, archiveKey, queryMode: true })
  collector.report("session-a", { event: "recall", success: true })
  assert.deepEqual(last(), { event: "recall", success: true })
  collector.report("session-a", { event: "ingress", estimatedSavedTokens: 7 })
  assert.deepEqual(last(), { event: "ingress", estimatedSavedTokens: 7 })

  // 调用方误传原文/路径/查询/原引用/callID、上层摘要（大写）、非 stock 工具与非法计数时，全部被剥离。
  const secrets = ["原文秘密🙂", "/home/user/secret/path.ts", "秘密查询", "lc1_" + "f".repeat(32), "call-secret-id"]
  collector.report("session-a", {
    event: "ingress", estimatedSavedTokens: 10, archiveKey: "LC1_" + "F".repeat(32), tool: "mcp_秘密工具",
    originalChars: -1, previewChars: 1.5, text: secrets[0], path: secrets[1], query: secrets[2],
    reference: secrets[3], callID: secrets[4],
  } as unknown as Parameters<typeof collector.report>[1])
  assert.deepEqual(last(), { event: "ingress", estimatedSavedTokens: 10 })
  collector.report("session-a", {
    event: "recall", success: true, archiveKey: "not-hex", offset: -3, returnedChars: Number.NaN,
    totalChars: 2.5, hasMore: "yes", queryMode: 1, text: secrets[0], query: secrets[2],
    reference: secrets[3], callID: secrets[4],
  } as unknown as Parameters<typeof collector.report>[1])
  assert.deepEqual(last(), { event: "recall", success: true })

  for (const line of lines) {
    const row = JSON.parse(line.slice("[opencode-live-compact] ".length)) as Record<string, unknown>
    assert.equal(row.sessionID, "session-a", "既有 sessionID 字段保持兼容")
    for (const secret of secrets) assert.equal(line.includes(secret), false, `日志行不得包含 ${secret}`)
  }
  const recallRow = lines.map(line => JSON.parse(line.slice("[opencode-live-compact] ".length)) as Record<string, unknown>)
    .find(row => row.event === "recall" && row.offset === 30)
  assert.deepEqual(
    { event: recallRow?.event, success: recallRow?.success, archiveKey: recallRow?.archiveKey, offset: recallRow?.offset, returnedChars: recallRow?.returnedChars, totalChars: recallRow?.totalChars, hasMore: recallRow?.hasMore, queryMode: recallRow?.queryMode },
    { event: "recall", success: true, archiveKey, offset: 30, returnedChars: 20, totalChars: 123, hasMore: true, queryMode: false },
  )
})

test("仅设置 metricsFile 而 diagnostics 关闭时不写行但保留内存计数", async t => {
  const directory = await mkdtemp(join(await realpath(tmpdir()), "lc-collector-fileonly-"))
  t.after(async () => { await rm(directory, { recursive: true, force: true }) })
  const file = join(directory, "metrics.jsonl")
  const lines: string[] = []
  t.mock.method(console, "error", (line: string) => lines.push(line))
  const collector = createCollector(readConfig({ metricsFile: file }))
  collector.report("session-a", {
    event: "ingress", estimatedSavedTokens: 10, archiveKey: "a".repeat(32), tool: "shell",
    originalChars: 100, previewChars: 10,
  })
  collector.report("session-a", {
    event: "recall", success: true, archiveKey: "a".repeat(32), offset: 0,
    returnedChars: 5, totalChars: 100, hasMore: true, queryMode: false,
  })
  await collector.flush()
  await assert.rejects(readFile(file, "utf8"), /ENOENT/, "diagnostics 关闭时即使有 metricsFile 也不应写行")
  assert.deepEqual(lines, [])
  const totals = collector.status("session-a").totals
  assert.equal(totals.ingressCount, 1)
  assert.equal(totals.ingressEstimatedSavedTokens, 10)
  assert.equal(totals.recallSuccess, 1)
})
