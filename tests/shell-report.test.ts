import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { SessionContext } from "@opencode/plugin/promise/session";
import { eligibleResult, matchingExitNotice, visibleToolText, replaceToolText, type Candidate } from "../src/engine/eligibility.ts";
import { reduce } from "../src/engine/reducer.ts";
import { applySpan, planSpan } from "../src/engine/span.ts";
import { parseShellReport, reportCommand } from "../src/engine/shell-report.ts";
import { estimateTokens, suffixSizes } from "../src/hooks/context.ts";
import { hashText } from "../src/recovery/integrity.ts";
import { RecoveryStore } from "../src/recovery/store.ts";
import { restore } from "../src/recovery/restore.ts";

const nodeCommand = "node --test --test-reporter=tap";
const tscCommand = "tsc --pretty false --listFiles";
const invocation = tscCommand + " --noEmit -p tsconfig.json";
function candidate(command: string, output: string, exit: number, id = "1"): Candidate {
  return { identity: { sessionID: "s", messageID: "m"+id, callID: id, partID: id, tool: "shell" }, tool: {
    name: "shell", id, time: { created: 1, completed: 2 }, type: "tool",
    state: { status: "completed", content: [{ type: "text", text: output }], metadata: { truncated: false, exit }, input: { command } },
  } };
}

const compiler = fileURLToPath(new URL("../node_modules/typescript/bin/tsc", import.meta.url));
test("real Node TAP output retains every failed block verbatim across individual, oversized and span cuts", async t => {
  const directory = await mkdtemp(join(tmpdir(), "lc-tap-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const script = [
    "import {test} from 'node:test';",
    "for (let i=0;i<65;i++) test('example '+i,()=>{});",
    "test.skip('壹',()=>{}); test.todo('later');",
    "test('wrong 🧪',()=>{throw Error('first\\nsecond')});",
    "test('different',()=>{throw Error('雪')});",
  ].join("\n");
  await writeFile(join(directory, "sample.mjs"), script);
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const run = spawnSync(process.execPath, ["--test", "--test-reporter=tap", "sample.mjs"], { encoding: "utf8", cwd: directory, env });
  assert.equal(run.status, 1, run.stderr);
  const source = run.stdout.replace(/\r?\n/g, "\r\n");
  const failure = source.slice(source.indexOf("# Subtest: wrong"), source.indexOf("1..69")).trimEnd();
  assert.ok(failure.includes("first") && failure.includes("雪"));
  for (const budget of [estimateTokens, (text: string) => text.length * 4]) {
    const cut = reduce(candidate(nodeCommand + " sample.mjs", source, 1), budget, 1000);
    assert.ok(cut);
    assert.match(cut.replacement, /69 tests, 65 passed, 2 failed, 1 skipped, 0 cancelled, 1 TODO/);
    assert.ok(cut.replacement.includes(failure));
    assert.equal(cut.sourceText, source);
    assert.ok(cut.replacement.includes(cut.reference) && cut.replacement.includes("offset 0"));
    assert.ok(cut.estimatedSavingsTokens > 0 && Buffer.byteLength(cut.replacement) < Buffer.byteLength(source));
  }
  // OpenCode 2.6.7 把退出提示作为第二个文本块，卡片仍须保留全部失败诊断。
  const currentNotice = candidate(nodeCommand + " sample.mjs", source, 1, "tap-current");
  Object.assign(currentNotice.tool.state, { content: [
    { type: "text", text: source }, { type: "text", text: "Exit code: 1" }] });
  const currentCut = reduce(currentNotice, estimateTokens, 1000);
  assert.ok(currentCut);
  assert.match(currentCut.replacement, /69 tests, 65 passed, 2 failed, 1 skipped, 0 cancelled, 1 TODO/);
  assert.ok(currentCut.replacement.includes(failure));
  assert.equal(currentCut.sourceText, source);
  assert.ok(currentCut.replacement.includes(currentCut.reference) && currentCut.replacement.includes("offset 0"));
  const currentPart = { type: "tool-result", id: "tap-current", name: "shell", result: { type: "content", value: [
    { type: "text", text: source }, { type: "text", text: "Exit code: 1" }] } } as const;
  const currentReplacement = replaceToolText(currentPart, currentCut.replacement);
  assert.equal(currentReplacement.result.type, "content");
  assert.deepEqual([...currentReplacement.result.value], [
    { type: "text", text: currentCut.replacement }, { type: "text", text: "Exit code: 1" }]);
  const messages: SessionContext["messages"] = [];
  const targets = ["1","2"].map(id => {
    const entry = candidate(nodeCommand, source, 1, id);
    messages.push({ role: "assistant", id: "m"+id, content: [{ type: "tool-call", id, name: "shell", input: { command: nodeCommand } }] },
      { role: "tool", content: [{ type: "tool-result", id, name: "shell", result: { type: "text", value: source } }] });
    return { ...entry, index: messages.length - 1 };
  });
  const span = planSpan("s", messages, targets, suffixSizes({ messages } as SessionContext), { estimateTokens, maxCutsPerCycle: 1, minimumSourceTokens: 1000 });
  assert.ok(span);
  const compacted = applySpan(messages, { ...span, version: 1, active: true }, hashText("[]"));
  assert.ok(compacted);
  for (const index of [1,3]) {
    const part = compacted[index]!.content[0]!;
    assert.ok(part.type === "tool-result" && part.result.type === "text" && typeof part.result.value === "string" && part.result.value.includes(failure));
  }
  const cut = reduce(candidate(nodeCommand, source, 1), estimateTokens, 1000)!;
  const store = new RecoveryStore({ directory });
  try {
    assert.equal(await store.preserve({ ...cut, original: source, checkpoint: cut.replacement }), true);
    const offset = [...source.slice(0, source.indexOf("wrong 🧪"))].length;
    const recalled = await restore(store, "s", cut.reference, offset, 300);
    assert.equal(recalled.status, "ok");
    assert.equal(recalled.text, [...source].slice(offset, offset+300).join(""));
  } finally { await store.close(); }
  for (const damaged of [source.replace("# fail 2", "# fail 0"), source.replace("not ok 69", "not ok 68"),
    source.replace("TAP version 13", "TAP version 13\nBail out!"), source.replace("# skipped 1", "# skipped 1\n# skipped 2"),
    source.replace("# tests 69", "# tests 68"), source.replace("# duration_ms", "# missing"), source+"# extra",
    source.replace("first", "P".repeat(9500)), source.replace("# Subtest:", "\u001b[32m# Subtest:")]) {
    assert.equal(reduce(candidate(nodeCommand, damaged, 1), estimateTokens, 1), undefined);
  }
  assert.equal(eligibleResult(candidate(nodeCommand, source, 0)), undefined);
  for (const command of ["", nodeCommand + " || true", "echo ok | node --test --test-reporter=tap"]) {
    assert.equal(eligibleResult(candidate(command, source, 0)), undefined);
  }
});

test("TypeScript compiler output keeps every location, global diagnostic and multiline detail", async t => {
  const directory = await mkdtemp(join(tmpdir(), "lc-tsc-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, "source.ts"), 'const first: string = 12;\nconst second: number = "abc";');
  await writeFile(join(directory, "tsconfig.json"), JSON.stringify({ compilerOptions: { target: "esnext", types: [] }, files: ["source.ts"] }));
  const run = spawnSync(process.execPath, [compiler, "--pretty", "false", "--listFiles", "--noEmit", "-p", "tsconfig.json"], { cwd: directory, encoding: "utf8" });
  assert.ok(run.status === 1 || run.status === 2, run.stderr);
  const item = candidate(invocation, run.stdout, run.status);
  const card = reduce(item, estimateTokens, 1000);
  assert.ok(card);
  for (const diagnostic of run.stdout.split(/\r?\n/).filter(line => line.includes("error TS"))) assert.ok(card.replacement.includes(diagnostic));
  assert.match(card.replacement, /TypeScript reported 2 diagnostics/);
  const global = spawnSync(process.execPath, [compiler, "--pretty", "false", "-p", "missing-project"], { cwd: directory, encoding: "utf8" });
  assert.ok(global.status);
  assert.ok(parseShellReport("tsc --pretty false", global.stdout, global.status)?.text.includes(global.stdout.trimEnd()));
  const diagnostic = "src/app.ts(2,9): error TS2322: 雪\r\n  Type detail";
  assert.ok(parseShellReport(tscCommand, diagnostic, 1)?.text.includes(diagnostic));
  for (const invalid of [diagnostic + "\nunknown content", "warning TS1111: text", diagnostic + "\nBail out!"]) {
    assert.equal(eligibleResult(candidate(invocation, invalid, 1)), undefined);
  }
  assert.equal(eligibleResult(candidate(invocation, diagnostic, 0)), undefined);
  assert.equal(eligibleResult(candidate(tscCommand + " | tee foo", diagnostic, 1)), undefined);
  assert.equal(reportCommand(invocation), tscCommand);
});

test("the stock shell exit part is preserved exactly and signed, stale, and unknown shapes fail closed", () => {
  const diagnostic = "error TS5058: The specified path does not exist.";
  const candidateWithNotice = candidate(tscCommand, diagnostic, 2);
  const state = candidateWithNotice.tool.state;
  assert.equal(state.status, "completed");
  Object.assign(state, { content: [{ type: "text", text: diagnostic }, { type: "text", text: "Exited with code 2" }] });
  const part = { type: "tool-result", id: "1", name: "shell", result: { type: "content", value: [
    { type: "text", text: diagnostic }, { type: "text", text: "Exited with code 2" }] } } as const;
  const value = visibleToolText(part);
  assert.deepEqual(value, { text: diagnostic, exit: 2 });
  assert.ok(eligibleResult(candidateWithNotice)?.report);
  assert.ok(matchingExitNotice(candidateWithNotice, value?.exit));
  assert.equal(matchingExitNotice(candidateWithNotice, 1), false);
  assert.equal(matchingExitNotice(candidateWithNotice, undefined), false);
  const replacement = replaceToolText(part, "checkpoint");
  assert.equal(replacement.result.type, "content");
  assert.equal(replacement.result.value[1], part.result.value[1]);
  assert.deepEqual(replacement.result.value[0], { type: "text", text: "checkpoint" });
  const signed = structuredClone(part);
  Object.assign(signed.result.value[0], { providerMetadata: { test: { signature: "retain" } } });
  assert.equal(visibleToolText(signed), undefined);
  assert.equal(visibleToolText({ ...part, result: { type: "content", value: [
    part.result.value[0], { type: "text", text: "NOT an exit notice" }] } }), undefined);
  Object.assign(state, { content: [{ type: "text", text: diagnostic }, { type: "text", text: "Exited with code 1" }] });
  assert.equal(eligibleResult(candidateWithNotice), undefined);
  for (const command of ["tsc --pretty true | tee build.txt", "node --test --test-reporter=spec sample.mjs || true"]) {
    assert.equal(eligibleResult(candidate(command, "✖ broken behaviour", 0)), undefined);
  }
});

test("OpenCode 2.6.7 的退出提示被严格解析并保留真实提示和诊断", () => {
  const diagnostic = "error TS5058: The specified path does not exist.";
  const candidateWithNotice = candidate(tscCommand, diagnostic, 2);
  const state = candidateWithNotice.tool.state;
  assert.equal(state.status, "completed");
  const outputPart = { type: "text", text: diagnostic } as const;
  const noticePart = { type: "text", text: "Exit code: 2" } as const;
  Object.assign(state, { content: [outputPart, noticePart] });
  const part = { type: "tool-result", id: "1", name: "shell", result: { type: "content", value: [
    outputPart, noticePart] } } as const;
  const value = visibleToolText(part);
  assert.deepEqual(value, { text: diagnostic, exit: 2 });
  const result = eligibleResult(candidateWithNotice);
  const report = result?.report;
  assert.ok(report);
  assert.match(report.text, /TypeScript reported 1 diagnostic\. Host exit 2\./);
  assert.ok(report.text.includes(diagnostic));
  assert.ok(matchingExitNotice(candidateWithNotice, value?.exit));
  assert.equal(matchingExitNotice(candidateWithNotice, 1), false);
  assert.equal(matchingExitNotice(candidateWithNotice, undefined), false);
  const replacement = replaceToolText(part, "checkpoint");
  assert.equal(replacement.result.type, "content");
  assert.deepEqual([...replacement.result.value], [{ type: "text", text: "checkpoint" }, noticePart]);
  // 两种格式都只接受与 metadata.exit 一致的非零安全整数。
  for (const malformed of ["Exit code: 0", "Exit code: unknown", "Exit code: 137 (SIGKILL)",
    "Exit code: 02", "Exit code:2", "Exit code: 2 ", "exit code: 2", "Exit code: 999999999999999999999",
    "Exited with code 0", "Exited with code 02", "Exited with code 2 ", "Exited with code 2 extra",
    "Exit code: 2\n", ""]) {
    Object.assign(state, { content: [outputPart, { type: "text", text: malformed }] });
    assert.equal(eligibleResult(candidateWithNotice), undefined, malformed);
    const badPart = { ...part, result: { ...part.result, value: [outputPart, { type: "text" as const, text: malformed }] } };
    assert.equal(visibleToolText(badPart), undefined, malformed);
  }
  Object.assign(state, { content: [outputPart, noticePart], metadata: { truncated: false, exit: 3 } });
  assert.equal(eligibleResult(candidateWithNotice), undefined);
  const extraKeys = structuredClone(part);
  Object.assign(extraKeys.result.value[1], { extra: true });
  assert.equal(visibleToolText(extraKeys), undefined);
  const signed = structuredClone(part);
  Object.assign(signed.result.value[1], { providerMetadata: { test: { signature: "retain" } } });
  assert.equal(visibleToolText(signed), undefined);
});
