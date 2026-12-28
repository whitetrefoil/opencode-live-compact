import assert from "node:assert/strict"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import type { Context } from "@opencode/plugin/promise/plugin"
import { readConfig } from "../src/config.ts"
import type { Candidate } from "../src/engine/eligibility.ts"
import { eligibleResult } from "../src/engine/eligibility.ts"
import { reduce } from "../src/engine/reducer.ts"
import { estimateTokens } from "../src/hooks/context.ts"
import { registerIngress } from "../src/hooks/ingress.ts"
import { archiveKeyForReference, codePointLength } from "../src/metrics/archive-key.ts"
import type { Collector } from "../src/metrics/collector.ts"
import { hashText, recoveryReference } from "../src/recovery/integrity.ts"
import { restore } from "../src/recovery/restore.ts"
import type { PreserveInput } from "../src/recovery/store.ts"
import { RecoveryStore } from "../src/recovery/store.ts"

type TextPart = { type: "text"; text: string }
type IngressEvent = {
  tool: string
  sessionID: string
  agent: string
  messageID: string
  id: string
  input: unknown
  status: "completed" | "error"
  result?: { output?: unknown; content?: unknown; metadata?: Record<string, unknown> }
  error?: { message: string }
  codemode?: boolean
}

const sessionID = "ses_ingress"
const messageID = "msg_ingress"
const readCallID = "call_ingress_read"

function readSource(path = "src/big.ts", count = 80) {
  const lines = Array.from({ length: count }, (_, index) =>
    `${index + 1}: export const value_${index} = "${"sample ".repeat(10)}";`)
  return { lines, text: [`Read file ${path}, lines 1-${count}`, ...lines].join("\n") }
}

function readEvent(options: { path?: string; text?: string; metadata?: unknown; output?: unknown } = {}): IngressEvent {
  const path = options.path ?? "src/big.ts"
  const text = options.text ?? readSource(path).text
  return {
    tool: "read", sessionID, agent: "build", messageID, id: readCallID,
    input: { path }, status: "completed",
    result: {
      output: "output" in options ? options.output : { type: "file", content: "structured original" },
      content: [{ type: "text", text }],
      metadata: ("metadata" in options ? options.metadata : { truncated: false, diagnostic: "keep" }) as Record<string, unknown>,
    },
  }
}

async function harness(options: {
  config?: Record<string, unknown>
  store?: RecoveryStore | Record<string, unknown>
  metrics?: Collector
} = {}) {
  const hooks: { name: string; callback: (event: IngressEvent) => Promise<void> | void }[] = []
  let disposed = 0
  const registration = { dispose: async () => { disposed++ } }
  const ctx = {
    tool: {
      hook: async (name: string, callback: (event: IngressEvent) => Promise<void> | void) => {
        hooks.push({ name, callback })
        return registration
      },
    },
  } as unknown as Context
  const measurements: Parameters<Collector["report"]>[1][] = []
  const metrics: Collector = options.metrics ?? {
    report: (_sessionID, measurement) => { measurements.push(measurement) },
    flush: async () => {},
  }
  const store = (options.store ?? { preserve: async () => true }) as unknown as RecoveryStore
  const result = await registerIngress(ctx, readConfig(options.config ?? {}), store, metrics)
  const fire = async (event: IngressEvent) => {
    for (const hook of hooks) await hook.callback(event)
  }
  return { result, hooks, fire, measurements, registration, disposed: () => disposed }
}

function tapFixture(tests: number, failing: number) {
  const lines = ["TAP version 13"]
  for (let index = 0; index < tests; index++) {
    const name = `case ${index}`
    lines.push(`# Subtest: ${name}`)
    if (index === failing) {
      lines.push(`not ok ${index + 1} - ${name}`)
      lines.push("  ---")
      lines.push("  duration_ms: 0.1")
      lines.push("  failureType: 'testCodeFailure'")
      lines.push("  error: |")
      lines.push("    Error: preserve this diagnostic")
      lines.push("  ...")
    } else {
      lines.push(`ok ${index + 1} - ${name}`)
      lines.push("  ---")
      lines.push("  duration_ms: 0.1")
      lines.push("  ...")
    }
  }
  lines.push(`1..${tests}`)
  lines.push(`# tests ${tests}`)
  lines.push("# suites 0")
  lines.push(`# pass ${tests - 1}`)
  lines.push("# fail 1")
  lines.push("# cancelled 0")
  lines.push("# skipped 0")
  lines.push("# todo 0")
  lines.push("# duration_ms 1")
  return lines.join("\n")
}

test("ingress 配置默认关闭且最小门槛回退为 8000 正整数", () => {
  const defaults = readConfig({})
  assert.equal(defaults.ingress, false)
  assert.equal(defaults.ingressMinimumTokens, 8_000)
  assert.equal(readConfig({ ingress: true }).ingress, true)
  assert.equal(readConfig({ ingress: "true" }).ingress, false)
  assert.equal(readConfig({ ingressMinimumTokens: 4_321 }).ingressMinimumTokens, 4_321)
  for (const invalid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "8000", null, true]) {
    assert.equal(readConfig({ ingressMinimumTokens: invalid }).ingressMinimumTokens, 8_000)
  }
})

test("未启用或 dryRun 时不注册钩子，注册异常按 fallback 返回 undefined", async () => {
  for (const options of [{}, { ingress: true, dryRun: true }]) {
    const f = await harness({ config: options })
    assert.equal(f.result, undefined)
    assert.deepEqual(f.hooks, [])
    assert.deepEqual(f.measurements, [])
  }
  const measurements: Parameters<Collector["report"]>[1][] = []
  const ctx = {
    tool: { hook: async () => { throw new Error("hook registration failed") } },
  } as unknown as Context
  const metrics: Collector = {
    report: (_sessionID, measurement) => { measurements.push(measurement) },
    flush: async () => {},
  }
  const result = await registerIngress(ctx, readConfig({ ingress: true }),
    { preserve: async () => true } as unknown as RecoveryStore, metrics)
  assert.equal(result, undefined)
  assert.ok(measurements.some(m => m.event === "fallback" && m.operation === "ingress-registration"))
})

test("成功时先完成备份再替换，保留 callID、output 与 metadata，并可精确召回", async t => {
  const directory = await mkdtemp(join(await realpath(tmpdir()), "lc-ingress-"))
  const store = new RecoveryStore({ directory, maxBytes: 1_000_000, maxRecords: 100 })
  t.after(async () => {
    await store.close()
    await rm(directory, { recursive: true, force: true })
  })
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const captured: PreserveInput[] = []
  const gatedStore = {
    preserve: async (input: PreserveInput) => {
      captured.push(input)
      await gate
      return store.preserve(input)
    },
  } as unknown as RecoveryStore
  const f = await harness({ config: { ingress: true, diagnostics: true, ingressMinimumTokens: 1_000 }, store: gatedStore })
  assert.ok(f.result)
  assert.equal(f.hooks.length, 1)
  assert.equal(f.hooks[0]?.name, "execute.after")
  const { text: source } = readSource()
  const event = readEvent({ text: source })
  const before = structuredClone(event)
  const outputRef = event.result?.output
  const metadataRef = event.result?.metadata
  const pending = f.fire(event)
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(captured.length, 1, "备份调用应已等待")
  assert.deepEqual(event, before, "备份成功前不得改写结果")
  release()
  await pending

  const backup = captured[0]!
  assert.equal(backup.identity.sessionID, sessionID)
  assert.equal(backup.identity.messageID, messageID)
  assert.equal(backup.identity.callID, readCallID)
  assert.equal(backup.identity.tool, "read")
  assert.equal(backup.original, source)
  assert.equal(backup.sourceHash, hashText(source))
  assert.equal(backup.reference, recoveryReference(backup.identity, backup.sourceHash))
  assert.match(backup.checkpoint, /\[Live Compact omitted lines \d+-\d+ from this inbound tool result\./)
  assert.ok(backup.checkpoint.includes(backup.reference))
  assert.equal(backup.checkpoint.includes("historical"), false)
  const content = event.result?.content as TextPart[]
  assert.equal(content.length, 1)
  assert.equal(content[0]?.text, backup.checkpoint)
  assert.equal(event.result?.output, outputRef)
  assert.equal(event.result?.metadata, metadataRef)
  assert.deepEqual(event.result?.metadata, { truncated: false, diagnostic: "keep" })
  assert.deepEqual(f.measurements, [{
    event: "ingress",
    estimatedSavedTokens: estimateTokens(source) - estimateTokens(backup.checkpoint),
    archiveKey: archiveKeyForReference(backup.reference),
    tool: "read",
    originalChars: codePointLength(source),
    previewChars: codePointLength(backup.checkpoint),
  }])
  const measured = f.measurements[0]
  assert.ok(measured?.event === "ingress" && measured.estimatedSavedTokens > 0)
  assert.match(measured.archiveKey!, /^[0-9a-f]{32}$/)
  assert.notEqual(measured.archiveKey, backup.reference.slice("lc1_".length), "archiveKey 不得是原引用的摘要部分本身")
  const serialized = JSON.stringify(f.measurements)
  assert.equal(serialized.includes(backup.reference), false, "指标不得含原始引用")
  assert.equal(serialized.includes(readCallID), false, "指标不得含 callID")
  assert.equal(serialized.includes("src/big.ts"), false, "指标不得含路径")

  const pages: string[] = []
  let offset = 0
  for (;;) {
    const recalled = await restore(store, sessionID, backup.reference, offset, 2_048)
    assert.equal(recalled.status, "ok")
    if (recalled.status !== "ok") throw new Error("recall failed")
    pages.push(recalled.text)
    if (recalled.nextOffset === null) break
    offset = recalled.nextOffset
  }
  assert.equal(pages.join(""), source)
  const lookup = await store.recall(sessionID, backup.reference)
  assert.ok(lookup.status === "ok")
  assert.equal(lookup.record.identity.callID, readCallID)
  assert.equal(lookup.record.identity.tool, "read")
  assert.equal(lookup.record.active, true)
  assert.equal(f.disposed(), 0)
  await f.result.dispose()
  assert.equal(f.disposed(), 1)
})

test("备份失败或异常时保留原文并按既有 fallback 记录", async () => {
  for (const mode of ["false", "throw"] as const) {
    const preserve = mode === "false"
      ? async (_input: PreserveInput): Promise<boolean> => false
      : async (_input: PreserveInput): Promise<boolean> => { throw new Error("archive unavailable") }
    const f = await harness({
      config: { ingress: true, ingressMinimumTokens: 1_000 },
      store: { preserve },
    })
    const event = readEvent()
    const before = structuredClone(event)
    await f.fire(event)
    assert.deepEqual(event, before, mode)
    assert.equal(f.measurements.some(measurement => measurement.event === "ingress"), false)
    const operation = mode === "false" ? "ingress-archive-unavailable" : "ingress"
    assert.ok(f.measurements.some(measurement =>
      measurement.event === "fallback" && measurement.operation === operation), mode)
  }
})

test("忽略失败、未知工具、多模态、结构化输出、敏感路径、已压缩与身份不明的结果", async () => {
  let preserves = 0
  const f = await harness({
    config: { ingress: true, ingressMinimumTokens: 1 },
    store: { preserve: async () => { preserves++; return true } },
  })
  const cases: { name: string; event: IngressEvent }[] = []
  const failed = readEvent()
  failed.status = "error"
  failed.error = { message: "tool failed" }
  delete failed.result
  cases.push({ name: "失败结果", event: failed })

  cases.push({ name: "未知工具", event: { ...readEvent(), tool: "mcp_fetch" } })
  cases.push({ name: "Code Mode 嵌套调用", event: { ...readEvent(), codemode: true } })

  const multimodal = readEvent()
  multimodal.result!.content = [
    { type: "text", text: readSource().text },
    { type: "file", uri: "data:image/png;base64,AA==", mime: "image/png", name: "image.png" },
  ]
  cases.push({ name: "多模态内容", event: multimodal })

  const outputOnly = readEvent()
  delete outputOnly.result!.content
  outputOnly.result!.output = { structured: "x".repeat(5_000) }
  cases.push({ name: "仅结构化输出", event: outputOnly })

  const extraField = readEvent()
  extraField.result!.content = [{ type: "text", text: readSource().text, providerMetadata: { test: true } }]
  cases.push({ name: "带附加字段的文本块", event: extraField })

  const tooManyParts = readEvent()
  tooManyParts.result!.content = [
    { type: "text", text: readSource().text }, { type: "text", text: "a" }, { type: "text", text: "b" },
  ]
  cases.push({ name: "超出两段内容", event: tooManyParts })

  const stringContent = readEvent()
  stringContent.result!.content = readSource().text
  cases.push({ name: "非归一化字符串内容", event: stringContent })

  cases.push({ name: "敏感说明文件", event: readEvent({ path: "src/AGENTS.md" }) })
  cases.push({ name: "敏感环境文件", event: readEvent({ path: ".env.local" }) })

  const compressed = readEvent()
  compressed.result!.content = [{
    type: "text",
    text: readSource().text.replace("40: ", "40: [Live Compact omitted lines 40-40 "),
  }]
  cases.push({ name: "已压缩结果", event: compressed })

  cases.push({ name: "缺少元数据", event: readEvent({ metadata: undefined }) })
  cases.push({ name: "元数据类型错误", event: readEvent({ metadata: { truncated: "false" } }) })

  for (const field of ["sessionID", "messageID", "id"] as const) {
    cases.push({ name: `缺少身份 ${field}`, event: { ...readEvent(), [field]: "" } })
  }

  const shellFailure = {
    tool: "shell", sessionID, agent: "build", messageID: "msg_shell", id: "call_shell_fail",
    input: { command: "echo hi" }, status: "completed" as const,
    result: {
      output: { output: "Error: boom", exitCode: 1 },
      content: [{ type: "text", text: "Error: boom" }, { type: "text", text: "Exit code: 1" }],
      metadata: { truncated: false, exit: 1, status: "completed" },
    },
  } satisfies IngressEvent
  cases.push({ name: "不可验证的失败 shell", event: shellFailure })

  const shellErrorLine = {
    ...shellFailure,
    id: "call_shell_error_line",
    result: { ...shellFailure.result, content: [{ type: "text", text: "Traceback: failed with error" }] },
  } satisfies IngressEvent
  cases.push({ name: "含错误词的通用 shell 输出", event: shellErrorLine })

  for (const { name, event } of cases) {
    const before = structuredClone(event)
    await f.fire(event)
    assert.deepEqual(event, before, name)
  }
  assert.equal(preserves, 0)
  assert.deepEqual(f.measurements, [])
})

test("shell 失败报告在两种宿主退出提示下都保留诊断、结构化 output 与提示原文", async () => {
  const command = "node --test --test-reporter=tap sample.mjs"
  const source = tapFixture(12, 3)
  for (const notice of ["Exited with code 1", "Exit code: 1"]) {
    const captured: PreserveInput[] = []
    const f = await harness({
      config: { ingress: true, diagnostics: true, ingressMinimumTokens: 1 },
      store: { preserve: async (input: PreserveInput) => { captured.push(input); return true } },
    })
    const output = { output: source, exitCode: 1, truncated: false }
    const metadata = { truncated: false, exit: 1, status: "completed" }
    const event: IngressEvent = {
      tool: "shell", sessionID, agent: "build", messageID: "msg_shell", id: "call_shell_report",
      input: { command }, status: "completed",
      result: {
        output,
        content: [{ type: "text", text: source }, { type: "text", text: notice }],
        metadata,
      },
    }
    await f.fire(event)
    const backup = captured[0]
    assert.ok(backup, notice)
    assert.equal(backup.original, source)
    assert.match(backup.checkpoint, /repetitive portion of this inbound tool result/)
    assert.ok(backup.checkpoint.includes("preserve this diagnostic"), notice)
    assert.ok(backup.checkpoint.includes("12 tests, 11 passed, 1 failed"), notice)
    assert.ok(backup.checkpoint.includes(backup.reference))
    const content = event.result?.content as TextPart[]
    assert.equal(content.length, 2)
    assert.equal(content[0]?.text, backup.checkpoint)
    assert.deepEqual(content[1], { type: "text", text: notice })
    assert.equal(event.result?.output, output)
    assert.equal(event.result?.metadata, metadata)
    assert.ok(f.measurements.some(m => m.event === "ingress" && m.estimatedSavedTokens > 0))
    const measured = f.measurements.find(m => m.event === "ingress")
    assert.ok(measured?.event === "ingress")
    assert.equal(measured.tool, "shell")
    assert.equal(measured.archiveKey, archiveKeyForReference(backup.reference))
    assert.equal(measured.originalChars, codePointLength(source), "原文码点数不含第二段退出提示")
    assert.equal(measured.previewChars, codePointLength(backup.checkpoint), "预览码点数不含第二段退出提示")
  }
})

test("ingress 预览与超长指针采用入站措辞而非历史措辞", () => {
  const { text } = readSource()
  const identity = { sessionID, messageID, partID: "p", callID: "c", tool: "read" }
  const candidate: Candidate = {
    identity,
    tool: {
      id: "c", name: "read", type: "tool", time: { created: 0 },
      state: {
        status: "completed", input: { path: "src/big.ts" },
        metadata: { truncated: false }, content: [{ type: "text", text }],
      },
    },
    suffixTokens: 0,
  }
  const parsed = eligibleResult(candidate)
  const cut = reduce(candidate, estimateTokens, 1_000, parsed, "ingress")
  assert.ok(cut)
  assert.match(cut.replacement, /from this inbound tool result\./)
  assert.equal(cut.replacement.includes("historical"), false)

  const wideLines = Array.from({ length: 90 }, (_, index) => `${index + 1}: ${"record ".repeat(300)}`)
  const wideText = ["Read file src/wide.ts, lines 1-90", ...wideLines].join("\n")
  const wideCandidate: Candidate = {
    identity: { ...identity, callID: "wide", partID: "wide" },
    tool: {
      id: "wide", name: "read", type: "tool", time: { created: 0 },
      state: {
        status: "completed", input: { path: "src/wide.ts" },
        metadata: { truncated: false }, content: [{ type: "text", text: wideText }],
      },
    },
    suffixTokens: 0,
  }
  const wide = reduce(wideCandidate, estimateTokens, 1, eligibleResult(wideCandidate), "ingress")
  assert.ok(wide)
  assert.match(wide.replacement, /oversized inbound read tool result/)
  assert.equal(wide.replacement.includes("historical"), false)
})

test("ingress 指标按 Unicode 码点计数且不含原文、路径、引用或 callID", async () => {
  const secretToken = "秘密标记🙂SECRET_TOKEN"
  const lines = Array.from({ length: 40 }, (_, index) =>
    `${index + 1}: ${"🙂漢字é".repeat(12)} ${secretToken} ${"sample ".repeat(6)}`)
  const source = [`Read file src/big.ts, lines 1-40`, ...lines].join("\n")
  // 测试数据必须能区分码点、UTF-16 单元与 UTF-8 字节三种口径。
  assert.notEqual([...source].length, source.length)
  assert.notEqual([...source].length, Buffer.byteLength(source, "utf8"))
  const captured: PreserveInput[] = []
  const f = await harness({
    config: { ingress: true, diagnostics: true, ingressMinimumTokens: 1 },
    store: { preserve: async (input: PreserveInput) => { captured.push(input); return true } },
  })
  const event = readEvent({ text: source })
  await f.fire(event)
  const backup = captured[0]
  assert.ok(backup)
  const measured = f.measurements.find(m => m.event === "ingress")
  assert.ok(measured?.event === "ingress")
  assert.equal(measured.tool, "read")
  assert.equal(measured.archiveKey, archiveKeyForReference(backup.reference))
  assert.equal(measured.originalChars, [...source].length)
  assert.equal(measured.previewChars, [...backup.checkpoint].length)
  const serialized = JSON.stringify(f.measurements)
  for (const forbidden of [secretToken, "🙂", "src/big.ts", backup.reference, readCallID, backup.checkpoint]) {
    assert.equal(serialized.includes(forbidden), false, `指标不得包含 ${JSON.stringify(forbidden)}`)
  }
})

test("指标上报抛错时 ingress 改写仍生效且不向工具调用方传播", async () => {
  const captured: PreserveInput[] = []
  const f = await harness({
    config: { ingress: true, ingressMinimumTokens: 1_000 },
    store: { preserve: async (input: PreserveInput) => { captured.push(input); return true } },
    metrics: {
      report: () => { throw new Error("metrics unavailable") },
      flush: async () => {},
    },
  })
  const event = readEvent()
  await f.fire(event)
  assert.ok(captured[0])
  const content = event.result?.content as TextPart[]
  assert.equal(content[0]?.text, captured[0]!.checkpoint, "备份成功后的替换不得被指标失败回滚")
})

test("diagnostics 未启用时 ingress 只报既有字段，不做摘要与码点计数", async () => {
  for (const config of [
    { ingress: true, ingressMinimumTokens: 1_000 },
    // 仅设置 metricsFile 时 collector 实际也不写行（须 diagnostics 开启），同样不应多算。
    { ingress: true, ingressMinimumTokens: 1_000, metricsFile: "/tmp/lc-metrics-should-not-write.jsonl" },
  ]) {
    const captured: PreserveInput[] = []
    const f = await harness({
      config,
      store: { preserve: async (input: PreserveInput) => { captured.push(input); return true } },
    })
    const { text: source } = readSource()
    const event = readEvent({ text: source })
    await f.fire(event)
    assert.ok(captured[0], "改写本身不受 diagnostics 开关影响")
    assert.deepEqual(f.measurements, [{
      event: "ingress",
      estimatedSavedTokens: estimateTokens(source) - estimateTokens(captured[0]!.checkpoint),
    }])
  }
})
