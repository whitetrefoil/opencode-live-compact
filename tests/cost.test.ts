import assert from "node:assert/strict";
import { test } from "node:test";
import type { Context } from "@opencode/plugin/promise/plugin";
import type { SessionContext } from "@opencode/plugin/promise/session";
import { readConfig } from "../src/config.ts";
import { planCuts, scorePlan, withinCacheRebuildBudget } from "../src/engine/planner.ts";
import type { Candidate, PlannerOptions } from "../src/engine/planner.ts";
import { reduce } from "../src/engine/reducer.ts";
import { planSpan, planSpans } from "../src/engine/span.ts";
import { replacementHooks } from "../src/hooks/replacement.ts";
import { estimateTokens, suffixSizes } from "../src/hooks/context.ts";
import type { Collector } from "../src/metrics/collector.ts";
import type { PreserveInput, RecoveryRecord, RecoveryStore } from "../src/recovery/store.ts";
import type { History } from "../src/state/reconciliation.ts";

type Message = SessionContext["messages"][number];
const sessionID = "ses_cost_test";
const options: PlannerOptions = { minimumSourceTokens: 1_000, maxCutsPerCycle: 3, estimateTokens };
const user = (id: string, text = "Keep this user instruction exactly."): Message => ({
  id, role: "user", content: [{ type: "text", text }],
});

function read(id: string, suffixTokens = 0, count = 160): Candidate {
  const lines = Array.from({ length: count }, (_, i) => `${i + 1}: export const value${i} = "${"example ".repeat(16)}";`);
  return {
    identity: { sessionID: "ses_ranking", messageID: `msg_${id}`, partID: id, callID: id, tool: "read" },
    suffixTokens,
    tool: { type: "tool", id, name: "read", time: { created: 0 }, state: {
      status: "completed", input: { path: "src/example.ts" }, metadata: { truncated: false },
      content: [{ type: "text", text: [`Read file src/example.ts, lines 1-${count}`, ...lines].join("\n") }],
    } },
  };
}

function fixture(groups: number[], width = 160, tail = "Keep recent work intact.") {
  const messages: Message[] = [user("user_prefix")];
  const available: (Candidate & { index: number })[] = [];
  let serial = 0;
  for (const [group, size] of groups.entries()) {
    if (group) messages.push(user(`user_${group}`));
    for (let index = 0; index < size; index++) {
      const id = `call_${++serial}`, messageID = `msg_${serial}`, path = `src/source-${serial}.ts`;
      const text = [`Read file ${path}, lines 1-24`, ...Array.from({ length: 24 }, (_, line) =>
        `${line + 1}: const record = "${"x".repeat(width)}";`)].join("\n");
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
  messages.push(user("user_tail", tail));
  return { messages, available, suffix: suffixSizes({ messages } as SessionContext) };
}

test("maxCacheRebuildRatio 默认未设置并忽略非法配置", () => {
  assert.equal(readConfig({}).maxCacheRebuildRatio, undefined);
  assert.equal(readConfig({ maxCacheRebuildRatio: 2 }).maxCacheRebuildRatio, 2);
  assert.equal(readConfig({ maxCacheRebuildRatio: 0.25 }).maxCacheRebuildRatio, 0.25);
  for (const invalid of [0, -1, NaN, Infinity, -Infinity, "2", null, true]) {
    assert.equal(readConfig({ maxCacheRebuildRatio: invalid }).maxCacheRebuildRatio, undefined);
  }
});

test("缓存重建预算按重建后缀与净省比例包含等号边界且默认不限制", () => {
  assert.equal(withinCacheRebuildBudget(100, 200, undefined), true);
  assert.equal(withinCacheRebuildBudget(100, 201, undefined), true);
  assert.equal(withinCacheRebuildBudget(100, 200, 2), true);
  assert.equal(withinCacheRebuildBudget(100, 201, 2), false);
  assert.equal(withinCacheRebuildBudget(100, 0, 0), true);
  assert.equal(withinCacheRebuildBudget(100, 1, 0), false);
  assert.equal(withinCacheRebuildBudget(100, 50, NaN), true);
  assert.equal(withinCacheRebuildBudget(NaN, 50, 2), false);
  assert.equal(withinCacheRebuildBudget(100, -1, 2), false);
});

test("单项候选遵守缓存重建预算边界、默认兼容与预算内次优选择", () => {
  const base = reduce(read("boundary", 0, 100), estimateTokens, options.minimumSourceTokens)!;
  assert.ok(base);
  const boundary = read("boundary", base.estimatedSavingsTokens * 2 - base.cacheSuffixTokens, 100);
  const boundaryCut = reduce(boundary, estimateTokens, options.minimumSourceTokens)!;
  assert.equal(boundaryCut.cacheSuffixTokens, boundaryCut.estimatedSavingsTokens * 2);
  assert.equal(planCuts([boundary], options).length, 1, "默认不设置预算时旧行为不变");
  assert.equal(planCuts([boundary], { ...options, maxCacheRebuildRatio: 2 }).length, 1, "等于上限仍允许");
  assert.deepEqual(planCuts([boundary], { ...options, maxCacheRebuildRatio: 2 - 1e-9 }), [], "超过上限拒绝");

  const badBase = reduce(read("slow", 0, 600), estimateTokens, options.minimumSourceTokens)!;
  const bad = read("slow", badBase.estimatedSavingsTokens * 3 - badBase.cacheSuffixTokens, 600);
  const good = read("good", 0, 120);
  const unbounded = planCuts([bad, good], { ...options, maxCutsPerCycle: 1 });
  assert.deepEqual(unbounded.map(cut => cut.identity.callID), ["slow"]);
  const bounded = planCuts([bad, good], { ...options, maxCutsPerCycle: 1, maxCacheRebuildRatio: 2 });
  assert.deepEqual(bounded.map(cut => cut.identity.callID), ["good"], "最高分组合超限时保留预算内次优组合");
});

test("单项组合可借后续节省满足预算而不提前剪枝", () => {
  const earlierBase = reduce(read("earlier", 0, 300), estimateTokens, options.minimumSourceTokens)!;
  const laterBase = reduce(read("later", 0, 120), estimateTokens, options.minimumSourceTokens)!;
  const earlier = read("earlier", earlierBase.estimatedSavingsTokens * 3 - earlierBase.cacheSuffixTokens, 300);
  const later = read("later", laterBase.estimatedSavingsTokens * 3 - laterBase.cacheSuffixTokens, 120);
  assert.deepEqual(planCuts([earlier], { ...options, maxCacheRebuildRatio: 2 }), []);
  assert.deepEqual(planCuts([later], { ...options, maxCacheRebuildRatio: 2 }), []);
  const cuts = planCuts([earlier, later], { ...options, maxCutsPerCycle: 2, maxCacheRebuildRatio: 2 });
  assert.deepEqual(cuts.map(cut => cut.identity.callID), ["earlier", "later"]);
  const saved = cuts.reduce((sum, cut) => sum + cut.estimatedSavingsTokens, 0);
  assert.ok(cuts[0]!.cacheSuffixTokens <= 2 * saved, "组合后的重建后缀与净省比例满足预算");
});

test("默认预算缺失时片段保留超大重建后缀的旧行为", () => {
  const source = fixture([2], 160, "x".repeat(400_000));
  const span = planSpan(sessionID, source.messages, source.available, source.suffix,
    { ...options, maxCutsPerCycle: 1 })!;
  assert.ok(span);
  assert.ok(span.suffix > span.saved * 50);
  assert.equal(planSpans(sessionID, source.messages, source.available, source.suffix,
    { ...options, maxCutsPerCycle: 1, maxCacheRebuildRatio: 2 }).length, 0);
});

test("片段缓存重建预算包含边界并保留预算内次优方案", () => {
  const emptyTail = fixture([2], 160, "");
  const baseSpan = planSpans(sessionID, emptyTail.messages, emptyTail.available, emptyTail.suffix,
    { ...options, maxCutsPerCycle: 1 })[0]!;
  assert.ok(baseSpan);
  const added = baseSpan.saved * 2 - baseSpan.suffix;
  assert.ok(Number.isSafeInteger(added) && added > 0);
  const boundary = fixture([2], 160, "x".repeat(4 * added));
  const spanOptions = { ...options, maxCutsPerCycle: 1 };
  const exact = planSpans(sessionID, boundary.messages, boundary.available, boundary.suffix, spanOptions)[0]!;
  assert.ok(exact);
  assert.equal(exact.suffix, exact.saved * 2);
  assert.equal(planSpans(sessionID, boundary.messages, boundary.available, boundary.suffix,
    { ...spanOptions, maxCacheRebuildRatio: 2 }).length, 1);
  assert.deepEqual(planSpans(sessionID, boundary.messages, boundary.available, boundary.suffix,
    { ...spanOptions, maxCacheRebuildRatio: 2 - 1e-9 }), []);

  const alternatives = fixture([3], 160);
  const best = planSpans(sessionID, alternatives.messages, alternatives.available, alternatives.suffix, spanOptions)[0]!;
  assert.ok(best);
  const limit = best.suffix / best.saved - 1e-6;
  const runnerUp = planSpans(sessionID, alternatives.messages, alternatives.available, alternatives.suffix,
    { ...spanOptions, maxCacheRebuildRatio: limit });
  assert.equal(runnerUp.length, 1);
  assert.notEqual(runnerUp[0]!.start, best.start);
  assert.ok(runnerUp[0]!.suffix / runnerUp[0]!.saved <= limit);
  assert.ok(scorePlan(runnerUp[0]!.saved, runnerUp[0]!.suffix) < scorePlan(best.saved, best.suffix),
    "预算过滤后保留分数更低的可行片段");
});

test("片段批次组合超限时保留预算内较少切片的次优方案", () => {
  const source = fixture([2, 2], 160);
  const batchOptions = { ...options, maxCutsPerCycle: 2 };
  const both = planSpans(sessionID, source.messages, source.available, source.suffix, batchOptions);
  assert.equal(both.length, 2);
  const totalSaved = both.reduce((sum, span) => sum + span.saved, 0);
  const combinedRatio = both[0]!.suffix / totalSaved;
  const singleRatio = both[1]!.suffix / both[1]!.saved;
  assert.ok(combinedRatio > singleRatio);
  const limit = (combinedRatio + singleRatio) / 2;
  const alternative = planSpans(sessionID, source.messages, source.available, source.suffix,
    { ...batchOptions, maxCacheRebuildRatio: limit });
  assert.equal(alternative.length, 1);
  assert.equal(alternative[0]!.start, both[1]!.start);
  assert.ok(alternative[0]!.suffix / alternative[0]!.saved <= limit);
});

const hookSessionID = "ses_cost_hook" as SessionContext["sessionID"];

function hookFixture(options: Record<string, unknown> = {}) {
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
  messages.push(user("msg_tail", "Keep recent work intact."));
  let history = [...rounds, { type: "assistant", id: "msg_finished", model, agent,
    content: [{ type: "text", text: "Done." }],
    tokens: { input: 30_000, output: 12, reasoning: 0, cache: { read: 0, write: 0 } } }] as History;
  const storage = new Map<string, unknown>(), archives = new Map<string, RecoveryRecord>();
  const queued: string[] = [];
  const ctx = {
    model: { list: async () => ({ data: [{ ...model, cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }] }] }) },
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
  const config = readConfig({ protectedToolRounds: 0, maxCutsPerCycle: 1, ...options });
  const request: SessionContext = { sessionID: hookSessionID, agent, model, system: [], tools: {}, options: {}, messages };
  const hooks = replacementHooks(ctx, config, store, metrics);
  return { hooks, request, queued, measurements, archives };
}

test("预算配置同时作用于单项和片段两条路径", async () => {
  const spans = hookFixture({ compactSpans: true });
  spans.hooks.context(spans.request);
  await spans.hooks.idle({ sessionID: hookSessionID, background: [] });
  assert.equal(spans.queued.length, 1);
  const spanDecision = spans.measurements.findLast(measurement => measurement.event === "planning");
  assert.equal(spanDecision?.event === "planning" ? spanDecision.strategy : undefined, "spans");

  const none = hookFixture({ compactSpans: true, maxCacheRebuildRatio: 0.001 });
  none.hooks.context(none.request);
  await none.hooks.idle({ sessionID: hookSessionID, background: [] });
  assert.equal(none.queued.length, 0);
  const noneDecision = none.measurements.findLast(measurement => measurement.event === "planning");
  assert.equal(noneDecision?.event === "planning" ? noneDecision.reason : undefined, "insufficient-savings");

  const individual = hookFixture({ compactSpans: false, maxCacheRebuildRatio: 1 });
  individual.hooks.context(individual.request);
  await individual.hooks.idle({ sessionID: hookSessionID, background: [] });
  assert.equal(individual.queued.length, 1);
  const individualDecision = individual.measurements.findLast(measurement => measurement.event === "planning");
  assert.equal(individualDecision?.event === "planning" ? individualDecision.strategy : undefined, "individual");
  assert.equal(individual.archives.size, 1);
});
