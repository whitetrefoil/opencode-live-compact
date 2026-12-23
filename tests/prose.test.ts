import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionContext } from "@opencode/plugin/promise/session";
import { eligibleResult } from "../src/engine/eligibility.ts";
import type { Candidate } from "../src/engine/eligibility.ts";
import { planCuts } from "../src/engine/planner.ts";
import type { PlannerOptions } from "../src/engine/planner.ts";
import { planSpans } from "../src/engine/span.ts";
import { estimateTokens, suffixSizes } from "../src/hooks/context.ts";

type Message = SessionContext["messages"][number];
const options: PlannerOptions = { minimumSourceTokens: 1_000, maxCutsPerCycle: 3, estimateTokens };

function proseCandidate(text: string, id = "prose"): Candidate {
  return {
    identity: { sessionID: "ses_prose", messageID: `msg_${id}`, partID: "text", callID: "text", tool: "assistant_text" },
    tool: {
      type: "tool", id: "text", name: "assistant_text", time: { created: 0, completed: 1 },
      state: { status: "completed", input: {}, content: [{ type: "text", text }] },
    },
  };
}

function proseText(highlight?: string): string {
  const lines = Array.from({ length: 24 }, (_, index) => `Observation ${index}: ${"x".repeat(200)}`);
  if (highlight) lines.splice(10, 0, highlight);
  return lines.join("\n");
}

test("中文高信号语句会保护旧回复不被单项压缩", () => {
  const signals = [
    "方案已定：按现有接口实现。",
    "该提案已被否决。",
    "待确认后再合并。",
    "约束：必须保留原有数据。",
    "当前阻塞在构建步骤。",
    "下一步：补充回归测试。",
    "构建失败后需要重试。",
    "必须保留用户数据。",
    "暂时不要修改配置。",
    "等用户确认后再提交。",
    "后续需要处理的问题：补充测试。",
    "决定采用方案 A。",
    "最终选择方案 B。",
    "改用方案 C。",
  ];
  for (const statement of signals) {
    const candidate = proseCandidate(proseText(statement));
    assert.equal(eligibleResult(candidate), undefined, statement);
    assert.deepEqual(planCuts([candidate], options), [], statement);
  }
});

test("普通提及选择或决定不会拒绝整段旧回复", () => {
  const lines = Array.from({ length: 24 }, (_, index) => `Observation ${index}: ${"x".repeat(200)}`);
  lines.splice(10, 0, "这里的选择和决定都是普通说明，这个决定为后续工作提供了参考。",
    "这个决定使用起来很方便，选择使用哪种方案需要权衡，我已定义好数据结构。",
    "确认按钮、非阻塞 I/O 与期待确认的提示都保持普通叙述，最终选择的影响也还需评估。");
  const candidate = proseCandidate(lines.join("\n"));
  assert.ok(eligibleResult(candidate), "普通叙述应保持可压缩");
  const [cut] = planCuts([candidate], options);
  assert.ok(cut, "普通叙述仍可走单项压缩");
  assert.ok(cut.estimatedSavingsTokens > 0);
});

test("高信号旧回复不会进入片段归档，其余合格回复仍可压缩", () => {
  const user = (id: string): Message => ({ id, role: "user", content: [{ type: "text", text: "Keep user instruction." }] });
  const messages: Message[] = [user("user_prefix")];
  const available: (Candidate & { index: number })[] = [];
  const entries = [proseText(), proseText(), proseText("下一步：实现状态汇总。"), proseText()];
  for (const [index, text] of entries.entries()) {
    const id = `prose_${index}`;
    messages.push({ role: "assistant", id: `msg_${id}`, content: [{ type: "text", text }] });
    available.push({ ...proseCandidate(text, id), index: messages.length - 1 });
  }
  messages.push(user("user_tail"));
  const suffix = suffixSizes({ messages } as SessionContext);
  const spans = planSpans("ses_prose", messages, available, suffix, { ...options, maxCutsPerCycle: 1 });
  assert.equal(spans.length, 1);
  const span = spans[0]!;
  assert.ok(span.end <= 3 || span.start > 3, "含高信号语句的回复必须留在片段之外");
});
