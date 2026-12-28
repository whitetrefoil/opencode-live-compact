import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashText, recoveryReference } from "../src/recovery/integrity.ts";
import { archiveKeyForReference } from "../src/metrics/archive-key.ts";
import { maxRecallQueryCodePoints, restore, restoreWithDiagnostics } from "../src/recovery/restore.ts";
import type { RecallLookup, RecoveryRecord } from "../src/recovery/store.ts";
import { RecoveryStore } from "../src/recovery/store.ts";
import plugin from "../src/index.ts";

const identity = { sessionID: "session-a", messageID: "msg", partID: "part", callID: "call", tool: "read" };

function recordFor(original: string): RecoveryRecord {
  const sourceHash = hashText(original);
  const reference = recoveryReference(identity, sourceHash);
  return { version: 1, active: true, identity, sourceHash, reference, checkpoint: `Recall ${reference}`, original };
}

function fixture(original: string, unavailable?: RecallLookup) {
  const record = recordFor(original);
  const calls: [string, string][] = [];
  const store = {
    recall: async (sessionID: string, reference: string): Promise<RecallLookup> => {
      calls.push([sessionID, reference]);
      if (unavailable) return unavailable;
      return { status: "ok", record };
    },
  };
  return { record, reference: record.reference, calls, store };
}

const unavailableAction = "Re-read the original source or rerun the relevant tool; do not infer omitted details.";

test("不传 query 时保持原有分页响应字段不变", async () => {
  const f = fixture("abcdef");
  const result = await restore(f.store, "session-a", f.reference, 1, 2);
  assert.deepEqual(result, { status: "ok", reference: f.reference, offset: 1, text: "bc", nextOffset: 3 });
  assert.equal("query" in result, false);
  assert.deepEqual(f.calls, [["session-a", f.reference]]);
});

test("emoji 与补充平面字符按 Unicode code point 查找并返回有限上下文", async () => {
  const f = fixture("前🙂lite🤖literal🙂literal尾");
  const first = await restore(f.store, "session-a", f.reference, 0, 4, "literal");
  assert.ok(first.status === "ok" && "query" in first);
  assert.equal(first.matchOffset, 7);
  assert.equal(first.matchLength, 7);
  assert.equal(first.offset, 7);
  assert.equal(first.text, "lite");
  assert.equal(first.nextOffset, 11);
  assert.equal(first.nextQueryOffset, 14);

  const second = await restore(f.store, "session-a", f.reference, first.nextQueryOffset, 64, "literal");
  assert.ok(second.status === "ok" && "query" in second);
  assert.equal(second.matchOffset, 15);
  assert.equal(second.nextQueryOffset, 22);
  const final = await restore(f.store, "session-a", f.reference, second.nextQueryOffset, 64, "literal");
  assert.deepEqual(final, { status: "no_match", reference: f.reference, query: "literal", offset: 22 });

  const emoji = await restore(f.store, "session-a", f.reference, 0, 2, "🤖");
  assert.ok(emoji.status === "ok" && "query" in emoji);
  assert.equal(emoji.matchOffset, 6);
  assert.equal(emoji.matchLength, 1);
  assert.equal(emoji.text, "🤖l");
  const skipped = await restore(f.store, "session-a", f.reference, 11, 8, "literal");
  assert.ok(skipped.status === "ok" && "query" in skipped);
  assert.equal(skipped.matchOffset, 15, "从匹配内部开始的检索仍应找到后续完整字面匹配");
});

test("检索按精确字面匹配而非正则，并明确报告无匹配", async () => {
  const f = fixture("a.c abc .*");
  const dotted = await restore(f.store, "session-a", f.reference, 0, 8, "a.c");
  assert.ok(dotted.status === "ok" && "query" in dotted);
  assert.equal(dotted.matchOffset, 0);
  assert.equal(dotted.text, "a.c abc ");
  const stars = await restore(f.store, "session-a", f.reference, 0, 8, ".*");
  assert.ok(stars.status === "ok" && "query" in stars);
  assert.equal(stars.matchOffset, 8);
  assert.equal(stars.matchLength, 2);
  const missing = await restore(f.store, "session-a", f.reference, 0, 8, "a+");
  assert.deepEqual(missing, { status: "no_match", reference: f.reference, query: "a+", offset: 0 });
});

test("错误查询与恶意长查询在访问存储前拒绝，边界长度按 code point 计算", async () => {
  const f = fixture("😀".repeat(maxRecallQueryCodePoints) + "x");
  const invalid = [
    await restore(f.store, "session-a", f.reference, 0, 16, ""),
    await restore(f.store, "session-a", f.reference, 0, 16, "a".repeat(maxRecallQueryCodePoints + 1)),
    await restore(f.store, "session-a", f.reference, 0, 16, "😀".repeat(maxRecallQueryCodePoints + 1)),
    await restore(f.store, "session-a", f.reference, 0, 16, "a".repeat(1_000_000)),
    await restore(f.store, "session-a", f.reference, 0, 16, 42 as unknown as string),
    await restore(f.store, "session-a", f.reference, -1, 16, "a"),
  ];
  assert.deepEqual(invalid.slice(0, 5).map(result => result.status),
    ["invalid_query", "invalid_query", "invalid_query", "invalid_query", "invalid_query"]);
  assert.equal(invalid[5]?.status, "invalid_range");
  assert.deepEqual(f.calls, [], "非法输入不得打开或访问存储");

  const valid = await restore(f.store, "session-a", f.reference, 0, 4, "😀".repeat(maxRecallQueryCodePoints));
  assert.ok(valid.status === "ok" && "query" in valid);
  assert.equal(valid.matchOffset, 0);
  assert.equal(valid.matchLength, maxRecallQueryCodePoints);
  assert.equal(valid.nextQueryOffset, maxRecallQueryCodePoints);
  assert.deepEqual(f.calls, [["session-a", f.reference]]);
});

test("检索始终通过原会话 store.recall 并保留不可用语义", async () => {
  const f = fixture("abc", { status: "unavailable", reason: "missing" });
  const result = await restore(f.store, "session-a", f.reference, 4, 8, "abc");
  assert.deepEqual(result, { status: "unavailable", reason: "missing", action: unavailableAction });
  assert.deepEqual(f.calls, [["session-a", f.reference]], "检索只查询所给引用一次，不扫描其他引用");

  const throwing = { recall: async () => { throw new Error("storage failed"); } };
  assert.deepEqual(await restore(throwing, "session-a", f.reference, 0, 8, "abc"),
    { status: "unavailable", reason: "storage-unavailable", action: unavailableAction });
});

test("restoreWithDiagnostics 给出实际页码点区间与总长，公开输出不变", async () => {
  const f = fixture("前🙂lite🤖literal🙂literal尾");
  const total = [..."前🙂lite🤖literal🙂literal尾"].length;
  assert.equal(total, 23);

  const plain = await restoreWithDiagnostics(f.store, "session-a", f.reference, 1, 2);
  assert.deepEqual(plain.result, { status: "ok", reference: f.reference, offset: 1, text: "🙂l", nextOffset: 3 });
  assert.deepEqual(plain.diagnostics, { queryMode: false, offset: 1, returnedChars: 2, totalChars: 23, hasMore: true });

  const last = await restoreWithDiagnostics(f.store, "session-a", f.reference, 21, 10);
  assert.deepEqual(last.diagnostics, { queryMode: false, offset: 21, returnedChars: 2, totalChars: 23, hasMore: false });
  assert.ok(last.result.status === "ok" && last.result.text === "l尾");

  const emptyAtEnd = await restoreWithDiagnostics(f.store, "session-a", f.reference, 23, 4);
  assert.deepEqual(emptyAtEnd.result, { status: "ok", reference: f.reference, offset: 23, text: "", nextOffset: null });
  assert.deepEqual(emptyAtEnd.diagnostics, { queryMode: false, offset: 23, returnedChars: 0, totalChars: 23, hasMore: false });

  // 查询模式的诊断 offset 是实际返回的上下文页起点（匹配处），不是调用方请求的 offset。
  const queried = await restoreWithDiagnostics(f.store, "session-a", f.reference, 0, 4, "literal");
  assert.ok(queried.result.status === "ok" && "query" in queried.result);
  assert.deepEqual(queried.diagnostics, { queryMode: true, offset: 7, returnedChars: 4, totalChars: 23, hasMore: true });

  const queriedEnd = await restoreWithDiagnostics(f.store, "session-a", f.reference, 0, 10, "尾");
  assert.deepEqual(queriedEnd.diagnostics, { queryMode: true, offset: 22, returnedChars: 1, totalChars: 23, hasMore: false });

  // collectCounts=false（diagnostics 关闭）时不计算整段总长，只保留无扫描的区间/布尔标记，结果不变。
  const uncounted = await restoreWithDiagnostics(f.store, "session-a", f.reference, 1, 2, undefined, { collectCounts: false });
  assert.deepEqual(uncounted.result, { status: "ok", reference: f.reference, offset: 1, text: "🙂l", nextOffset: 3 });
  assert.deepEqual(uncounted.diagnostics, { queryMode: false, offset: 1, hasMore: true });

  // 与包裹层 restore() 的公开输出逐字一致。
  assert.deepEqual(await restore(f.store, "session-a", f.reference, 0, 4, "literal"), queried.result);
});

test("restoreWithDiagnostics 失败分支只带 queryMode 且不回传查询或引用文本", async () => {
  const secretQuery = "不存在的秘密查询🙂";
  const f = fixture("abc");
  const noMatch = await restoreWithDiagnostics(f.store, "session-a", f.reference, 0, 8, secretQuery);
  assert.equal(noMatch.result.status, "no_match");
  assert.deepEqual(noMatch.diagnostics, { queryMode: true });

  const unavailable = fixture("abc", { status: "unavailable", reason: "missing" });
  const gone = await restoreWithDiagnostics(unavailable.store, "session-a", unavailable.reference, 0, 8);
  assert.equal(gone.result.status, "unavailable");
  assert.deepEqual(gone.diagnostics, { queryMode: false });

  const invalidRange = await restoreWithDiagnostics(f.store, "session-a", f.reference, 99, 8);
  assert.equal(invalidRange.result.status, "invalid_range");
  assert.deepEqual(invalidRange.diagnostics, { queryMode: false });
  assert.deepEqual((await restoreWithDiagnostics(f.store, "session-a", f.reference, -1, 8, "x")).diagnostics, { queryMode: true });
  assert.deepEqual((await restoreWithDiagnostics(f.store, "session-a", f.reference, 0, 8, "")).diagnostics, { queryMode: true });

  for (const diagnostics of [noMatch.diagnostics, gone.diagnostics, invalidRange.diagnostics]) {
    assert.equal(JSON.stringify(diagnostics).includes(secretQuery), false);
    assert.equal(JSON.stringify(diagnostics).includes(f.reference), false);
  }
});

test("query offset 超出 Unicode 原文末尾为 invalid_range、恰等于末尾为 no_match（含关闭计数）", async () => {
  // 码点：前(0) 🙂(1) a(2) b(3) c(4) 尾(5)，总长 6；末尾 offset 为 6。
  const f = fixture("前🙂abc尾");
  for (const collectCounts of [true, false]) {
    const options = { collectCounts };
    const beyond = await restoreWithDiagnostics(f.store, "session-a", f.reference, 7, 4, "尾", options);
    assert.deepEqual(beyond.result, { status: "invalid_range" }, `collectCounts=${collectCounts} 超界不应误报 no_match`);
    assert.deepEqual(beyond.diagnostics, { queryMode: true });

    const atEnd = await restoreWithDiagnostics(f.store, "session-a", f.reference, 6, 4, "尾", options);
    assert.deepEqual(atEnd.result, { status: "no_match", reference: f.reference, query: "尾", offset: 6 });
    assert.deepEqual(atEnd.diagnostics, { queryMode: true });

    // 公开包装层 restore() 保持同一旧版语义。
    assert.deepEqual(await restore(f.store, "session-a", f.reference, 7, 4, "尾"), { status: "invalid_range" });
    assert.deepEqual(await restore(f.store, "session-a", f.reference, 6, 4, "尾"),
      { status: "no_match", reference: f.reference, query: "尾", offset: 6 });
  }
});

type CapturedTool = {
  name: string;
  execute: (input: Record<string, unknown>, ctx: { sessionID: string }) => Promise<{ content: string }>;
};

async function pluginHarness(options: { directory: string; metricsFile?: string; diagnostics?: boolean }) {
  const tools = new Map<string, CapturedTool>();
  const registration = { dispose: async () => {} };
  const editor = { add: (tool: CapturedTool) => { tools.set(tool.name, tool); } };
  const ctx = {
    options: {
      archiveDirectory: options.directory,
      diagnostics: options.diagnostics ?? true,
      ...(options.metricsFile ? { metricsFile: options.metricsFile } : {}),
    },
    location: { directory: options.directory },
    event: {
      subscribe: ({ signal }: { signal: AbortSignal }) => ({
        [Symbol.asyncIterator]() {
          return {
            next(): Promise<IteratorResult<never>> {
              return new Promise((_resolve, reject) => {
                if (signal.aborted) reject(new Error("aborted"));
                else signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
              });
            },
            return: async () => ({ done: true as const, value: undefined }),
          };
        },
      }),
    },
    storage: { remove: async () => {} },
    session: { hook: async () => registration, context: async () => { throw new Error("unused"); } },
    tool: {
      transform: async (callback: (editor: unknown) => void) => { callback(editor); return registration; },
      reload: async () => {},
      hook: async () => registration,
    },
  };
  const setup = (plugin as unknown as { setup: (ctx: unknown) => Promise<(() => Promise<void>) | undefined> }).setup;
  const cleanup = await setup(ctx);
  assert.equal(typeof cleanup, "function", "插件 setup 应返回清理函数");
  const recall = tools.get("live_compact_recall");
  assert.ok(recall, "应注册 live_compact_recall");
  return { cleanup: cleanup!, recall, tools };
}

test("插件层 recall 指标行：同 archiveKey 关联分页与查询、无敏感原文且公开输出不变", async t => {
  const directory = await mkdtemp(join(await realpath(tmpdir()), "lc-recall-metrics-"));
  const archiveDirectory = join(directory, "archive");
  const metricsFile = join(directory, "metrics.jsonl");
  t.after(async () => { await rm(directory, { recursive: true, force: true }); });

  const original = "前🙂秘密原文XYZ尾🙂后";
  const identity = { sessionID: "session-a", messageID: "msg-secret", partID: "part-secret", callID: "call-secret-id", tool: "read" };
  const sourceHash = hashText(original);
  const reference = recoveryReference(identity, sourceHash);
  const seeder = new RecoveryStore({ directory: archiveDirectory, maxBytes: 1_000_000, maxRecords: 100 });
  assert.equal(await seeder.preserve({
    identity, reference, sourceHash, checkpoint: `Recall ${reference}`, original,
  }), true);
  await seeder.close();

  const { cleanup, recall } = await pluginHarness({ directory: archiveDirectory, metricsFile });
  const run = async (input: Record<string, unknown>) => {
    const output = await recall.execute(input, { sessionID: "session-a" });
    return JSON.parse(output.content) as Record<string, unknown>;
  };

  const firstPage = await run({ reference, offset: 0, limit: 3 });
  assert.deepEqual(firstPage, { status: "ok", reference, offset: 0, text: "前🙂秘", nextOffset: 3 });
  const secondPage = await run({ reference, offset: 3, limit: 3 });
  assert.deepEqual(secondPage, { status: "ok", reference, offset: 3, text: "密原文", nextOffset: 6 });
  // 重复请求同一页产生新行但区间相同；续页区间随 nextOffset 前进（消费端按 archiveKey+区间区分）。
  const repeatPage = await run({ reference, offset: 0, limit: 3 });
  assert.deepEqual(repeatPage, firstPage);
  const queried = await run({ reference, offset: 0, limit: 3, query: "秘密原文" });
  assert.ok(queried.status === "ok" && queried.query === "秘密原文");
  assert.equal(queried.offset, 2, "公开输出保持原语义：查询页从匹配点开始");
  const noMatch = await run({ reference, offset: 0, limit: 3, query: "不存在🙂查询" });
  assert.equal(noMatch.status, "no_match");
  const missing = await run({ reference: `lc1_${"0".repeat(32)}`, offset: 0, limit: 3 });
  assert.equal(missing.status, "unavailable");

  await cleanup();
  const rows = (await readFile(metricsFile, "utf8")).trim().split("\n").map(line => JSON.parse(line) as Record<string, unknown>);
  const recallRows = rows.filter(row => row.event === "recall");
  assert.equal(recallRows.length, 6);
  const archiveKey = archiveKeyForReference(reference);
  assert.match(archiveKey!, /^[0-9a-f]{32}$/);
  for (const row of recallRows) assert.equal(row.sessionID, "session-a", "既有 sessionID 字段兼容");

  assert.deepEqual(
    recallRows.slice(0, 3).map(({ archiveKey: key, offset, returnedChars, totalChars, hasMore, queryMode, success }) =>
      ({ archiveKey: key, offset, returnedChars, totalChars, hasMore, queryMode, success })),
    [
      { archiveKey, offset: 0, returnedChars: 3, totalChars: 12, hasMore: true, queryMode: false, success: true },
      { archiveKey, offset: 3, returnedChars: 3, totalChars: 12, hasMore: true, queryMode: false, success: true },
      { archiveKey, offset: 0, returnedChars: 3, totalChars: 12, hasMore: true, queryMode: false, success: true },
    ],
  );
  const queryRow = recallRows[3]!;
  assert.equal(queryRow.archiveKey, archiveKey);
  assert.equal(queryRow.offset, 2, "查询模式行报告实际返回页起点");
  assert.equal(queryRow.returnedChars, 3);
  assert.equal(queryRow.totalChars, 12);
  assert.equal(queryRow.hasMore, true);
  assert.equal(queryRow.queryMode, true);
  assert.deepEqual(
    { success: recallRows[4]?.success, queryMode: recallRows[4]?.queryMode, archiveKey: recallRows[4]?.archiveKey, offset: recallRows[4]?.offset, totalChars: recallRows[4]?.totalChars },
    { success: false, queryMode: true, archiveKey, offset: undefined, totalChars: undefined },
  );
  assert.equal(recallRows[5]?.success, false);
  assert.equal(recallRows[5]?.queryMode, false);
  assert.equal(recallRows[5]?.archiveKey, archiveKeyForReference(`lc1_${"0".repeat(32)}`));

  const serialized = JSON.stringify(recallRows);
  for (const forbidden of [original, "秘密原文", "不存在🙂查询", reference, "call-secret-id", "msg-secret", "part-secret"]) {
    assert.equal(serialized.includes(forbidden), false, `recall 指标行不得包含 ${JSON.stringify(forbidden)}`);
  }
});

test("插件层指标日志抛错时 recall 仍返回已恢复文本", async t => {
  const directory = await mkdtemp(join(await realpath(tmpdir()), "lc-recall-isolation-"));
  const archiveDirectory = join(directory, "archive");
  t.after(async () => { await rm(directory, { recursive: true, force: true }); });
  const original = "可恢复🙂文本";
  const identity = { sessionID: "session-a", messageID: "msg", partID: "part", callID: "call", tool: "read" };
  const sourceHash = hashText(original);
  const reference = recoveryReference(identity, sourceHash);
  const seeder = new RecoveryStore({ directory: archiveDirectory, maxBytes: 1_000_000, maxRecords: 100 });
  assert.equal(await seeder.preserve({ identity, reference, sourceHash, checkpoint: `Recall ${reference}`, original }), true);
  await seeder.close();

  const { cleanup, recall } = await pluginHarness({ directory: archiveDirectory, diagnostics: true });
  t.mock.method(console, "error", () => { throw new Error("log unavailable"); });
  const output = await recall.execute({ reference, offset: 0, limit: 3 }, { sessionID: "session-a" });
  assert.deepEqual(JSON.parse(output.content), { status: "ok", reference, offset: 0, text: "可恢复", nextOffset: 3 });
  await cleanup();
});

test("插件层 diagnostics 未启用时 recall 不写行、不计数但保留内存 totals", async t => {
  const directory = await mkdtemp(join(await realpath(tmpdir()), "lc-recall-off-"));
  const archiveDirectory = join(directory, "archive");
  const metricsFile = join(directory, "metrics.jsonl");
  t.after(async () => { await rm(directory, { recursive: true, force: true }); });
  const original = "关闭诊断🙂仍计数";
  const identity = { sessionID: "session-a", messageID: "msg", partID: "part", callID: "call", tool: "read" };
  const sourceHash = hashText(original);
  const reference = recoveryReference(identity, sourceHash);
  const seeder = new RecoveryStore({ directory: archiveDirectory, maxBytes: 1_000_000, maxRecords: 100 });
  assert.equal(await seeder.preserve({ identity, reference, sourceHash, checkpoint: `Recall ${reference}`, original }), true);
  await seeder.close();

  const { cleanup, recall, tools } = await pluginHarness({ directory: archiveDirectory, metricsFile, diagnostics: false });
  const output = await recall.execute({ reference, offset: 0, limit: 3 }, { sessionID: "session-a" });
  assert.deepEqual(JSON.parse(output.content), { status: "ok", reference, offset: 0, text: "关闭诊", nextOffset: 3 });
  const statusTool = tools.get("live_compact_status");
  assert.ok(statusTool);
  const status = JSON.parse((await statusTool.execute({}, { sessionID: "session-a" })).content) as {
    last?: Record<string, unknown>;
    totals: { recallSuccess: number };
  };
  assert.equal(status.totals.recallSuccess, 1, "原有内存计数保留");
  assert.deepEqual(status.last, { event: "recall", success: true, queryMode: false, offset: 0, hasMore: true });
  await cleanup();
  await assert.rejects(readFile(metricsFile, "utf8"), /ENOENT/, "仅 metricsFile 而 diagnostics 关闭时不应写行");
});
