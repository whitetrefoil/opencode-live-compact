import assert from "node:assert/strict";
import { test } from "node:test";
import type { Context } from "@opencode/plugin/promise/plugin";
import type { SessionContext } from "@opencode/plugin/promise/session";
import { readConfig } from "../src/config.ts";
import { planCuts } from "../src/engine/planner.ts";
import type { Candidate, PlannerOptions } from "../src/engine/planner.ts";
import { reduce } from "../src/engine/reducer.ts";
import { planSpans } from "../src/engine/span.ts";
import { estimateTokens, normalizedSuffixSizes, normalizedTokensAfterPart, suffixSizes, tokensAfterPart } from "../src/hooks/context.ts";
import { replacementHooks } from "../src/hooks/replacement.ts";
import type { Collector } from "../src/metrics/collector.ts";
import { canonicalHistoryView } from "../src/recovery/integrity.ts";
import type { PreserveInput, RecoveryRecord, RecoveryStore } from "../src/recovery/store.ts";
import type { History } from "../src/state/reconciliation.ts";

type Message = SessionContext["messages"][number];
type UserPart = Extract<Message, { role: "user" }>["content"][number];
type ToolPart = Extract<Message, { role: "tool" }>["content"][number];
const sessionID = "ses_normalized_suffix";
const options: PlannerOptions = { minimumSourceTokens: 1_000, maxCutsPerCycle: 3, estimateTokens };
const user = (id: string, text = "Keep this user instruction exactly."): Message => ({
  id, role: "user", content: [{ type: "text", text }],
});
const noIdUser = (text: string): Message => ({ role: "user", content: [{ type: "text", text }] });

function fixture(groups: number[], { tail = "Keep recent work intact.", noIdTail = "" }: { tail?: string; noIdTail?: string } = {}) {
  const messages: Message[] = [user("user_prefix")];
  const available: (Candidate & { index: number })[] = [];
  let serial = 0;
  for (const [group, size] of groups.entries()) {
    if (group) messages.push(user(`user_${group}`));
    for (let index = 0; index < size; index++) {
      const id = `call_${++serial}`, messageID = `msg_${serial}`, path = `src/source-${serial}.ts`;
      const text = [`Read file ${path}, lines 1-24`, ...Array.from({ length: 24 }, (_, line) =>
        `${line + 1}: const record = "${"x".repeat(160)}";`)].join("\n");
      messages.push({ role: "assistant", id: messageID,
        content: [{ type: "tool-call", id, name: "read", input: { path } }] });
      const resultIndex = messages.length;
      messages.push({ role: "tool", content: [{ type: "tool-result", id, name: "read",
        result: { type: "text", value: text } }] });
      available.push({ index: resultIndex, identity: { sessionID, messageID, callID: id, partID: id, tool: "read" },
        tool: { type: "tool", id, name: "read", time: { created: 1, completed: 2 },
          state: { status: "completed", input: { path }, metadata: { truncated: false },
            content: [{ type: "text", text }] } } });
    }
  }
  if (noIdTail) messages.push(noIdUser(noIdTail));
  messages.push(user("user_tail", tail));
  return { messages, available, suffix: suffixSizes({ messages } as SessionContext) };
}

const withSuffix = (available: (Candidate & { index: number })[], messages: readonly Message[], sizes: readonly number[]) =>
  available.map(candidate => ({ ...candidate,
    suffixTokens: (sizes[candidate.index + 1] ?? 0) + normalizedTokensAfterPart(messages[candidate.index]!, 0) }));

test("规范化后缀与 canonical 投影一致并排除无 id 用户与已标记 phase part，原始后缀保持不变", () => {
  const phasePart = (text: string, value: unknown = true) => ({ type: "text", synthetic: true, text,
    metadata: { "oh-my-opencode-slim.phaseReminder": value } }) as unknown as UserPart;
  const mediaPart = (data: string) => ({ type: "media",
    media: { source: { type: "base64", data, mediaType: "image/png" } }, filename: "media.png" }) as unknown as UserPart;
  const decoratedAssistant = { id: "msg_1", role: "assistant", sessionID: "ses_extra", agent: "build",
    cache: { type: "ephemeral" }, content: [{ type: "reasoning", text: "reasoning kept" },
      { type: "text", text: "assistant reply", cache: { type: "ephemeral" } }] } as unknown as Message;
  const messages: Message[] = [
    { id: "user_1", role: "user", content: [
      { type: "text", text: "persisted instruction" },
      phasePart("phase guidance"),
      { type: "text", synthetic: true, text: "unmarked synthetic" } as unknown as UserPart,
      phasePart("marker not exactly true", "true"),
    ] },
    noIdUser("x".repeat(4_000)),
    decoratedAssistant,
    { role: "tool", id: "msg_tool", content: [{ type: "tool-result", id: "call_1", name: "read",
      result: { type: "text", value: "tool output" }, cache: { type: "ephemeral" } } as unknown as ToolPart ] },
    { id: "", role: "user", content: [{ type: "text", text: "empty id user" }] },
    { id: "user_media", role: "user", content: [mediaPart("persisted-media")] },
    { role: "user", content: [mediaPart("request-only-media")] } as unknown as Message,
    user("user_tail", "tail"),
  ];
  const { canonical, rawToCanonical } = canonicalHistoryView(messages);
  const canonicalSuffix = new Array<number>(canonical.length + 1).fill(0);
  for (let index = canonical.length - 1; index >= 0; index--) {
    canonicalSuffix[index] = canonicalSuffix[index + 1]! + 4 + tokensAfterPart(canonical[index]!, -1);
  }
  const expected: number[] = new Array<number>(messages.length + 1).fill(0);
  for (let index = messages.length - 1; index >= 0; index--) {
    expected[index] = rawToCanonical[index] === undefined ? expected[index + 1]! : canonicalSuffix[rawToCanonical[index]!]!;
  }
  assert.deepEqual(normalizedSuffixSizes(messages), expected,
    "按原始下标索引的规范化后缀应逐项等于 canonical 投影后缀映射");
  const raw = suffixSizes({ messages } as SessionContext);
  assert.ok(raw[0]! > expected[0]!, "原始后缀仍包含无 id 用户消息（上下文门槛口径不变）");
  assert.equal(raw[1]! - raw[2]!, 4 + estimateTokens("x".repeat(4_000)));
  assert.equal(expected[1], expected[2], "规范化口径下无 id 用户消息贡献 0");
  assert.equal(normalizedTokensAfterPart(messages[0]!, 0),
    estimateTokens("unmarked synthetic") + estimateTokens("marker not exactly true"),
    "part 之后仅排除精确标记的 phase part，未标记与标记值不精确为 true 的 part 保留");
  assert.ok(tokensAfterPart(messages[0]!, 0) > normalizedTokensAfterPart(messages[0]!, 0));
});

test("individual 与 spans 在同一规范化后缀下比例等号边界一致且原始口径会拒绝", () => {
  const noIdTail = "y".repeat(40_000);
  // spans：以持久尾填充使规范化重建后缀恰为净省的 2 倍（无 id 尾部不参与）。
  const empty = fixture([2], { tail: "", noIdTail });
  const emptyNormalized = normalizedSuffixSizes(empty.messages);
  const baseSpan = planSpans(sessionID, empty.messages, empty.available, empty.suffix,
    { ...options, maxCutsPerCycle: 1, normalizedSuffixSizes: emptyNormalized })[0]!;
  assert.ok(baseSpan);
  const spanAdded = baseSpan.saved * 2 - baseSpan.suffix;
  assert.ok(Number.isSafeInteger(spanAdded) && spanAdded > 0);
  const padded = fixture([2], { tail: "x".repeat(4 * spanAdded), noIdTail });
  const paddedNormalized = normalizedSuffixSizes(padded.messages);
  const exactSpan = planSpans(sessionID, padded.messages, padded.available, padded.suffix,
    { ...options, maxCutsPerCycle: 1, normalizedSuffixSizes: paddedNormalized })[0]!;
  assert.ok(exactSpan);
  assert.equal(exactSpan.suffix, exactSpan.saved * 2, "规范化后缀恰达 2 倍上限");
  const firstState = padded.available[0]!.tool.state;
  const firstPart = firstState.status === "completed" ? firstState.content[0] : undefined;
  assert.equal(exactSpan.suffix, paddedNormalized[padded.available[0]!.index + 1]! +
    estimateTokens(firstPart?.type === "text" ? firstPart.text : "") - exactSpan.saved,
    "span 重建后缀由同一规范化后缀数组导出");
  assert.equal(planSpans(sessionID, padded.messages, padded.available, padded.suffix,
    { ...options, maxCutsPerCycle: 1, normalizedSuffixSizes: paddedNormalized, maxCacheRebuildRatio: 2 }).length, 1,
    "等于上限仍允许");
  assert.deepEqual(planSpans(sessionID, padded.messages, padded.available, padded.suffix,
    { ...options, maxCutsPerCycle: 1, normalizedSuffixSizes: paddedNormalized, maxCacheRebuildRatio: 2 - 1e-9 }), [],
    "超过上限拒绝");
  assert.equal(planSpans(sessionID, padded.messages, padded.available, padded.suffix,
    { ...options, maxCutsPerCycle: 1, maxCacheRebuildRatio: 2 })[0]!.suffix, exactSpan.suffix,
    "未共享数组的直调回退现算与共享数组结果一致");
  const clean = fixture([2], { tail: "x".repeat(4 * spanAdded) });
  const cleanSpan = planSpans(sessionID, clean.messages, clean.available, clean.suffix,
    { ...options, maxCutsPerCycle: 1 })[0]!;
  assert.equal(cleanSpan.saved, exactSpan.saved);
  assert.equal(cleanSpan.suffix, exactSpan.suffix, "无 id 尾部不影响规范化后缀与净省");
  assert.equal(cleanSpan.start, exactSpan.start, "原始坐标不变");

  // individual：候选 suffixTokens 取自同一规范化数组，恰达 2 倍上限时允许、超限拒绝。
  const last = empty.available.at(-1)!;
  const baseCut = reduce({ ...last, suffixTokens: 0 }, estimateTokens, options.minimumSourceTokens)!;
  const desiredAfter = baseCut.estimatedSavingsTokens * 2 - baseCut.cacheSuffixTokens;
  const added = desiredAfter - emptyNormalized[last.index + 1]!;
  assert.ok(Number.isSafeInteger(added) && added > 0);
  const cutPadded = fixture([2], { tail: "x".repeat(4 * added), noIdTail });
  const cutNormalized = normalizedSuffixSizes(cutPadded.messages);
  const [normalizedCandidate] = withSuffix([cutPadded.available.at(-1)!], cutPadded.messages, cutNormalized);
  const exactCut = reduce(normalizedCandidate!, estimateTokens, options.minimumSourceTokens)!;
  assert.equal(exactCut.cacheSuffixTokens, exactCut.estimatedSavingsTokens * 2);
  assert.equal(planCuts([normalizedCandidate!], { ...options, maxCutsPerCycle: 1, maxCacheRebuildRatio: 2 }).length, 1);
  assert.deepEqual(planCuts([normalizedCandidate!], { ...options, maxCutsPerCycle: 1, maxCacheRebuildRatio: 2 - 1e-9 }), []);
  const [rawCandidate] = withSuffix([cutPadded.available.at(-1)!], cutPadded.messages,
    suffixSizes({ messages: cutPadded.messages } as SessionContext));
  const rawCut = reduce(rawCandidate!, estimateTokens, options.minimumSourceTokens)!;
  assert.ok(rawCut.cacheSuffixTokens > rawCut.estimatedSavingsTokens * 2,
    "原始后缀包含无 id 尾部，同一比例上限下应拒绝");
  assert.deepEqual(planCuts([rawCandidate!], { ...options, maxCutsPerCycle: 1, maxCacheRebuildRatio: 2 }), []);
});

test("规范化后缀不改变原始媒体边界与 span 坐标", () => {
  const media: Message = { role: "user", id: "msg_media", content: [{
    type: "media", media: { source: { type: "base64", data: "media-payload", mediaType: "image/png" } },
    filename: "media.png" }] } as unknown as Message;
  const build = (noIdTail: string) => {
    const source = fixture([2, 2], { noIdTail });
    const messages = [...source.messages];
    messages.splice(5, 0, media);
    const available = source.available.map(candidate => ({
      ...candidate, index: candidate.index >= 5 ? candidate.index + 1 : candidate.index }));
    return { messages, available };
  };
  const injected = build("z".repeat(40_000));
  const spans = planSpans(sessionID, injected.messages, injected.available,
    suffixSizes({ messages: injected.messages } as SessionContext),
    { ...options, maxCutsPerCycle: 2, normalizedSuffixSizes: normalizedSuffixSizes(injected.messages) });
  assert.equal(spans.length, 1, "媒体之前的片段不得生成 span");
  assert.ok(spans[0]!.start > 5, "span 起点仍位于原始媒体下标之后");
  const clean = build("");
  const cleanSpans = planSpans(sessionID, clean.messages, clean.available,
    suffixSizes({ messages: clean.messages } as SessionContext), { ...options, maxCutsPerCycle: 2 });
  assert.equal(cleanSpans[0]!.start, spans[0]!.start);
  assert.equal(cleanSpans[0]!.saved, spans[0]!.saved);
  assert.equal(cleanSpans[0]!.suffix, spans[0]!.suffix, "无 id 尾部不进入规范化重建后缀");
});

const hookSessionID = "ses_normalized_hook" as SessionContext["sessionID"];
function hookFixture(optionsBag: Record<string, unknown> = {}) {
  const model = { providerID: "local", id: "fixture" } as SessionContext["model"];
  const agent = "build" as SessionContext["agent"];
  const messages: Message[] = [user("msg_prefix", "Keep requirements.")];
  const rounds: unknown[] = [];
  for (let index = 0; index < 2; index++) {
    const id = `call_${index}`, messageID = `msg_${index}`, path = `src/cost-${index}.ts`;
    const text = [`Read file ${path}, lines 1-24`, ...Array.from({ length: 24 }, (_, line) =>
      `${line + 1}: const record = "${"x".repeat(160)}";`)].join("\n");
    messages.push({ role: "assistant", id: messageID,
      content: [{ type: "tool-call", id, name: "read", input: { path } }] },
      { role: "tool", content: [{ type: "tool-result", id, name: "read", result: { type: "text", value: text } }] });
    rounds.push({ type: "assistant", id: messageID, model, agent, content: [{ type: "tool", id, name: "read",
      time: { created: 1, completed: 2 }, state: { status: "completed", input: { path }, metadata: { truncated: false },
        content: [{ type: "text", text }] } }] });
  }
  // 无 id 用户尾部含大量 tokens：原始口径会远超比例上限，规范化口径应整体排除。
  messages.push(noIdUser("y".repeat(40_000)));
  messages.push(user("msg_tail", "Keep recent work intact."));
  const history = [...rounds, { type: "assistant", id: "msg_finished", model, agent,
    content: [{ type: "text", text: "Done." }],
    tokens: { input: 30_000, output: 12, reasoning: 0, cache: { read: 0, write: 0 } } }] as History;
  const storage = new Map<string, unknown>(), archives = new Map<string, RecoveryRecord>();
  const queued: string[] = [];
  const ctx = {
    agent: { get: async () => ({}) },
    storage: { get: async (key: string) => storage.get(key), set: async (key: string, value: unknown) => { storage.set(key, value) } },
    session: { context: async () => history, compact: async ({ id }: { id: string }) => { queued.push(id) } },
  } as unknown as Context;
  const store = {
    preserveBatch: async (inputs: PreserveInput[]) => {
      for (const input of inputs) archives.set(input.reference, { ...input, active: true, version: 1 });
      return true;
    },
    getBatch: async () => [],
  } as unknown as RecoveryStore;
  const measurements: Parameters<Collector["report"]>[1][] = [];
  const metrics: Collector = { report: (_id, measurement) => { measurements.push(measurement) }, flush: async () => {} };
  const config = readConfig({ protectedToolRounds: 0, maxCutsPerCycle: 1, ...optionsBag });
  const request: SessionContext = { sessionID: hookSessionID, agent, model, system: [], tools: {}, options: {}, messages };
  const hooks = replacementHooks(ctx, config, store, metrics);
  return { hooks, request, queued, measurements, archives };
}

test("混合规划同用规范化后缀时两条路径均可准入且重建后缀不含无 id 尾部", async () => {
  for (const [compactSpans, strategy] of [[true, "spans"], [false, "individual"]] as const) {
    const f = hookFixture({ compactSpans, dryRun: true, maxCacheRebuildRatio: 1 });
    f.hooks.context(f.request);
    await f.hooks.idle({ sessionID: hookSessionID, background: [] });
    const decision = f.measurements.findLast(measurement => measurement.event === "planning");
    assert.equal(decision?.event === "planning" ? decision.strategy : undefined, strategy);
    const cut = f.measurements.findLast(measurement => measurement.event === "cut");
    assert.ok(cut?.event === "cut");
    assert.ok(cut.estimatedCacheSuffixTokens <= cut.estimatedSavedTokens, "重建后缀/净省不超过上限 1");
    assert.ok(cut.estimatedCacheSuffixTokens < 5_000, "重建后缀已排除约 10000 tokens 的无 id 尾部");
    assert.equal(f.queued.length, 0, "dryRun 不排队");
  }
  const individual = hookFixture({ compactSpans: false, maxCacheRebuildRatio: 1 });
  individual.hooks.context(individual.request);
  await individual.hooks.idle({ sessionID: hookSessionID, background: [] });
  assert.equal(individual.queued.length, 1, "非 dryRun 的 individual 路径实际排队并走原有备份流程");
  assert.equal(individual.archives.size, 1);
  const rejected = hookFixture({ compactSpans: true, maxCacheRebuildRatio: 0.001 });
  rejected.hooks.context(rejected.request);
  await rejected.hooks.idle({ sessionID: hookSessionID, background: [] });
  assert.equal(rejected.queued.length, 0, "极小比例上限仍拒绝规范化后的完整方案");
  const rejectedDecision = rejected.measurements.findLast(measurement => measurement.event === "planning");
  assert.equal(rejectedDecision?.event === "planning" ? rejectedDecision.reason : undefined, "insufficient-savings");
});
