import assert from "node:assert/strict";
import { test } from "node:test";
import { hashText, recoveryReference } from "../src/recovery/integrity.ts";
import { maxRecallQueryCodePoints, restore } from "../src/recovery/restore.ts";
import type { RecallLookup, RecoveryRecord } from "../src/recovery/store.ts";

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
