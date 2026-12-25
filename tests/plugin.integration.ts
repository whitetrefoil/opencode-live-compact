import assert from "node:assert/strict";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { OpenCodeClient } from "@opencode/client";
import type { SessionContext } from "@opencode/plugin/promise/session";
import { startOpenCode, waitForTurn } from "../benchmarks/runner/opencode.ts";
import { test } from "node:test";
import { RecoveryStore } from "../src/recovery/store.ts";
import { estimateTokens } from "../src/hooks/context.ts";

interface ChatMessage {
  role: string;
  content?: string | readonly { type: string; text?: string }[];
  reasoning_content?: string;
  tool_call_id?: string;
  tool_calls?: readonly { id: string; function: { name: string } }[];
}

interface ChatRequest {
  model: string;
  stream?: boolean;
  messages: ChatMessage[];
  tools?: { function: { name: string } }[];
  max_tokens?: number;
  max_completion_tokens?: number;
}

interface ToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

function contentText(message: ChatMessage | undefined): string | undefined {
  if (!message?.content) return;
  return typeof message.content === "string" ? message.content : message.content.map((part) => part.text ?? "").join("");
}

function result(request: ChatRequest, id: string) {
  return request.messages.find((message) => message.role === "tool" && message.tool_call_id === id);
}

// 从 OpenAI-compatible 请求中提取全部图片 data URL（协议无关，不预设 part 形状）。
function imageDataUrls(request: ChatRequest): string[] {
  const urls = JSON.stringify(request.messages).match(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/g) ?? [];
  return [...new Set(urls)];
}

const mediaRemovalHint = /(?:does not support|unsupported|not supported|omitted|removed|skipped|dropped|budget)[^\n]{0,60}(?:image|media|picture|photo)|(?:image|media|picture|photo)[^\n]{0,60}(?:does not support|unsupported|not supported|omitted|removed|skipped|dropped|budget)/i;

function assertNoMediaRemovalHint(request: ChatRequest) {
  // 只扫描 user 消息（含宿主注入的 synthetic reminder）：检查点文本本身含 omitted、
  // read 伴随文本两版不一致，system prompt 也可能合法提及媒体能力，均不作提示信号。
  const text = request.messages.filter((message) => message.role === "user")
    .map((message) => contentText(message) ?? "").join("\n");
  assert.doesNotMatch(text, mediaRemovalHint, "宿主不应提示图片不受支持或被媒体预算移除");
}

// 把宿主内部媒体表示（data URL 或 base64 资产）归一为 data URL 语义键，两门禁版本通用。
function mediaSemanticKey(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  const source = record["source"] && typeof record["source"] === "object"
    ? record["source"] as Record<string, unknown> : undefined;
  const direct = [record["uri"], record["url"], record["data"], source?.["uri"], source?.["url"], source?.["data"]]
    .find((item) => typeof item === "string") as string | undefined;
  if (!direct) return undefined;
  if (direct.startsWith("data:")) return direct;
  const mediaType = [record["mediaType"], record["mime"], source?.["mediaType"], source?.["mime"]]
    .find((item) => typeof item === "string") as string | undefined;
  return mediaType ? `data:${mediaType};base64,${direct}` : direct;
}

function nativeMediaKeys(messages: readonly SessionContext["messages"][number][]): string[] {
  const keys: string[] = [];
  const push = (value: unknown) => {
    const key = mediaSemanticKey(value);
    if (key) keys.push(key);
  };
  for (const message of messages) {
    for (const part of message.content) {
      if (part.type === "media") push((part as unknown as Record<string, unknown>)["media"]);
      else if (part.type === "tool-result" && part.result.type === "content") {
        for (const item of part.result.value) if (item.type === "file") push(item);
      }
    }
  }
  return keys;
}

function stageNumber(request: ChatRequest): number | undefined {
  // 从后往前寻找确实包含完整阶段文本的 user 消息：read 图片后的 lowering 可能把图片
  // 作为新的 image-only user 消息追加在末尾，它没有阶段文本，不能遮蔽真正的阶段消息。
  for (let index = request.messages.length - 1; index >= 0; index--) {
    const message = request.messages[index]!;
    if (message.role !== "user") continue;
    const match = contentText(message)?.match(/^lc-integration-stage-(\d+)$/);
    if (match) return Number(match[1]);
  }
  return undefined;
}

function writeCompletion(response: ServerResponse, request: ChatRequest, sequence: number, toolCall?: ToolCall, text = "Verified offline fixture checkpoint.", reasoning?: string) {
  const info = { id: `chatcmpl-fixture-${sequence}`, created: 1, model: request.model };
  const usage = { prompt_tokens: Math.ceil(JSON.stringify(request.messages).length / 4), completion_tokens: 12, total_tokens: 0 };
  usage.total_tokens = usage.prompt_tokens + usage.completion_tokens;
  const message = toolCall ? {
    role: "assistant",
    ...(reasoning ? { reasoning_content: reasoning } : {}),
    tool_calls: [{ id: toolCall.id, type: "function", function: { name: toolCall.name, arguments: JSON.stringify(toolCall.input) } }],
  } : { role: "assistant", content: text };
  const finishReason = toolCall ? "tool_calls" : "stop";
  if (!request.stream) {
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ ...info, object: "chat.completion", choices: [{ index: 0, message, finish_reason: finishReason }], usage }));
    return;
  }
  const chunk = (choices: unknown[], metrics?: typeof usage) => `data: ${JSON.stringify({ ...info, object: "chat.completion.chunk", choices, usage: metrics })}\n\n`;
  const delta = "tool_calls" in message ? { ...message, tool_calls: message.tool_calls?.map((call) => ({ index: 0, ...call })) } : message;
  response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
  response.write(chunk([{ index: 0, delta, finish_reason: null }]));
  response.write(chunk([{ index: 0, delta: {}, finish_reason: finishReason }]));
  response.end(chunk([], usage) + "data: [DONE]\n\n");
}

const readID = (stage: number, index: number) => `call_lc_read_${stage}_${index}`;
const recallID = (stage: number) => `call_lc_recall_${stage}`;
// 独立检索阶段避开 shell 用例的 22/23 与 24/25 分配。
const recallSearchStage = 26;
const recallSearchNextID = (stage: number) => `${recallID(stage)}_next`;
const ingressStage = 30;
const ingressFailureStage = 31;
const ingressReadID = "call_lc_ingress_read";
const ingressFindCallID = "call_lc_ingress_find_call";
const ingressFindQueryID = "call_lc_ingress_find_query";
const ingressRecallID = "call_lc_ingress_recall";
const ingressStatusID = "call_lc_ingress_status";
const ingressFailureReadID = "call_lc_ingress_failure_read";
const ingressQuery = "ingress-diagnostic-marker";
const ingressDefaultStage = 32;
const ingressDefaultReadID = "call_lc_ingress_default_read";
const ingressDefaultRecallID = "call_lc_ingress_default_recall";
const ingressLargeQuery = "ingress-large-target-marker-7f3a9c";
// 媒体场景阶段避开既有 1-26/30-32：27 媒体前文本、28 read 图片、29 媒体后文本、33 压缩后跟进。
const mediaBeforeStage = 27;
const mediaImageStage = 28;
const mediaAfterStage = 29;
const mediaFollowStage = 33;
const mediaImageReadID = "call_lc_media_pixel";
// 极小合成 1x1 PNG（69 bytes，chunk CRC 与 IDAT Adler32 均经标准库校验）；不在断言中硬编码其 base64 的宿主规范化结果。
const mediaPixelPNGBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
const reasoningText = (id: string) => `Inspect ${id} before continuing the offline fixture. Preserve this reasoning exactly. 🔍`;
const archiveMarker = /\[Live Compact omitted .* reference (lc1_[0-9a-f]{32}) and offset (\d+) /;
// A roomy fixture model makes any accidental near-capacity trigger observable.
const fixtureContextTokens = 262_144;

async function scriptedProvider(span = false, reads = 5, reasoning = false) {
  const requests = new Map<number, ChatRequest[]>();
  const compactionRequests: ChatRequest[] = [];
  const errors: unknown[] = [];
  let nextResponse = 1;
  let previousReference: string | undefined;
  const http = createServer(async (incoming, response) => {
    if (incoming.method !== "POST" || incoming.url !== "/v1/chat/completions") {
      response.writeHead(404).end();
      return;
    }
    try {
      const chunks: Uint8Array[] = [];
      for await (const chunk of incoming) chunks.push(chunk);
      const request = JSON.parse(Buffer.concat(chunks).toString()) as ChatRequest;
      const stage = stageNumber(request);
      // 先按模板标记识别手动 compaction：其请求可能携带旧阶段文本并暴露 read 工具，
      // 不能被 stageNumber 误判为普通 primary 请求而返回非摘要文本。
      const compaction = request.messages.some((message) => contentText(message)?.includes("<template>\n## Objective"));
      if (compaction || !stage || !request.tools?.some((tool) => tool.function.name === "read")) {
        if (compaction) compactionRequests.push(request);
        writeCompletion(response, request, nextResponse++, undefined, compaction ? "## Objective\n- Exercise the offline coding fixtures." : undefined);
        return;
      }
      const entries = requests.get(stage) ?? [];
      entries.push(request);
      requests.set(stage, entries);
      if (stage === 2 && entries.length === 1) {
        response.writeHead(503, { "Content-Type": "application/json", "Retry-After": "0" });
        response.end(JSON.stringify({ error: { message: "Intentional offline retry", type: "server_error" } }));
        return;
      }
      let call: ToolCall | undefined;
      if ([1, 4, 6, 9, 11, 13, 15].includes(stage)) {
        for (let index = 1; index <= reads; index++) {
          const id = readID(stage, index);
          if (result(request, id)) continue;
          call = { id, name: "read", input: { path: `fixture-${index}.ts` } };
          break;
        }
      }
      if (stage === mediaBeforeStage || stage === mediaAfterStage) {
        const count = stage === mediaBeforeStage ? 2 : 5;
        const offset = stage === mediaBeforeStage ? 0 : 2;
        for (let index = 1; index <= count; index++) {
          const id = readID(stage, index);
          if (result(request, id)) continue;
          call = { id, name: "read", input: { path: `fixture-${index + offset}.ts` } };
          break;
        }
      }
      if (stage === mediaImageStage && !result(request, mediaImageReadID)) {
        call = { id: mediaImageReadID, name: "read", input: { path: "pixel.png" } };
      }
      if (stage === 22 || stage === 24) {
        for (const [id, command] of [["call_tap", "node --test --test-reporter=tap sample.mjs"],
          ["call_tsc", "tsc --pretty false --listFiles -p tsconfig.json"]] as const) {
          if ((stage === 22 ? id === "call_tap" : id === "call_tsc") && !result(request, id)) { call = { id, name: "shell", input: { command, description: "Run offline report fixture" } }; break; }
        }
      }
      if (stage === 21 && !result(request, "call_lc_status")) {
        call = { id: "call_lc_status", name: "live_compact_status", input: {} };
      }
      if (stage === 2 && !result(request, recallID(stage))) {
        const match = span
          ? request.messages.map(contentText).find(text => text?.startsWith("[Live Compact completed span"))
            ?.match(/ reference (lc1_[0-9a-f]{32}) and offset (\d+) /)
          : contentText(result(request, readID(1, 1)))?.match(archiveMarker);
        assert.ok(match?.[1] && match[2], "first follow-up should carry the previous turn's checkpoint");
        previousReference = match[1];
        call = { id: recallID(stage), name: "live_compact_recall", input: { reference: previousReference, offset: Number(match[2]), limit: 33 } };
      }
      if ((stage === 5 || stage === 8) && !result(request, recallID(stage))) {
        assert.ok(previousReference);
        call = { id: recallID(stage), name: "live_compact_recall", input: { reference: previousReference, limit: 25 } };
      }
      if (stage === recallSearchStage && !result(request, recallID(stage))) {
        assert.ok(previousReference);
        call = { id: recallID(stage), name: "live_compact_recall", input: {
          reference: previousReference, offset: 0, limit: 64, query: "original 0:0 🔍" } };
      } else if (stage === recallSearchStage && !result(request, recallSearchNextID(stage))) {
        assert.ok(previousReference);
        const found = JSON.parse(contentText(result(request, recallID(stage))) ?? "null");
        assert.equal(found.status, "ok");
        assert.equal(typeof found.nextQueryOffset, "number");
        call = { id: recallSearchNextID(stage), name: "live_compact_recall", input: {
          reference: previousReference, offset: found.nextQueryOffset, limit: 64, query: "original 0:0 🔍" } };
      }
      if (stage === ingressStage) {
        if (!result(request, ingressReadID)) {
          call = { id: ingressReadID, name: "read", input: { path: "ingress-fixture.txt" } };
        } else if (!result(request, ingressFindCallID)) {
          call = { id: ingressFindCallID, name: "live_compact_find", input: { callID: ingressReadID } };
        } else if (!result(request, ingressFindQueryID)) {
          call = { id: ingressFindQueryID, name: "live_compact_find", input: { query: ingressQuery } };
        } else if (!result(request, ingressRecallID)) {
          const found = JSON.parse(contentText(result(request, ingressFindCallID)) ?? "null") as {
            status?: string;
            matches?: readonly { reference?: string }[];
          };
          assert.equal(found.status, "ok");
          assert.ok(found.matches?.length);
          call = { id: ingressRecallID, name: "live_compact_recall", input: {
            reference: found.matches[0]?.reference, offset: 0, limit: 2_048 } };
        } else if (!result(request, ingressStatusID)) {
          call = { id: ingressStatusID, name: "live_compact_status", input: {} };
        }
      }
      if (stage === ingressFailureStage && !result(request, ingressFailureReadID)) {
        call = { id: ingressFailureReadID, name: "read", input: { path: "ingress-fixture.txt" } };
      }
      if (stage === ingressDefaultStage) {
        if (!result(request, ingressDefaultReadID)) {
          call = { id: ingressDefaultReadID, name: "read", input: { path: "ingress-large-fixture.ts" } };
        } else if (!result(request, ingressDefaultRecallID)) {
          const visible = contentText(result(request, ingressDefaultReadID));
          const match = visible?.match(archiveMarker);
          assert.ok(match?.[1], "large read should be ingress-shortened under the default threshold");
          call = { id: ingressDefaultRecallID, name: "live_compact_recall", input: {
            reference: match[1], offset: 0, limit: 128, query: ingressLargeQuery } };
        }
      }
      if (stage === 6 && !call) {
        response.writeHead(422, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ error: { message: "Intentional offline model failure", type: "invalid_request_error" } }));
        return;
      }
      if (stage === 9 && !call) {
        response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
        response.flushHeaders();
        return;
      }
      if (call) assert.ok(request.tools.some((tool) => tool.function.name === call.name),
        `missing ${call.name}. Available tools: ${request.tools.map((tool) => tool.function.name).join(", ")}`);
      const prose = stage === 18 ? Array.from({ length: 400 }, (_, index) =>
        `Paragraph ${index}: ${"This explains the sample and illustrates how it works. ".repeat(4)}`).join("\n") : undefined;
      writeCompletion(response, request, nextResponse++, call, prose, reasoning && call ? reasoningText(call.id) : undefined);
    } catch (error) {
      errors.push(error);
      response.writeHead(422, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: { message: "Invalid offline fixture request", type: "invalid_request_error" } }));
    }
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const address = http.address();
  assert.ok(address && typeof address !== "string");
  return {
    baseURL: `http://127.0.0.1:${address.port}/v1`,
    requests,
    compactionRequests,
    errors,
    close: async () => {
      const closed = once(http, "close");
      http.close();
      http.closeAllConnections();
      await closed;
    },
  };
}

async function waitForModel(client: OpenCodeClient, signal: AbortSignal) {
  for (;;) {
    signal.throwIfAborted();
    const models = await client.model.list(undefined, { signal }).catch(() => undefined);
    if (models?.data.some((model) => model.providerID === "local" && model.id === "fixture")) return;
    await delay(200, undefined, { signal });
  }
}

async function prompt(client: OpenCodeClient, sessionID: string, stage: number, signal: AbortSignal) {
  const before = await client.session.get({ sessionID }, { signal });
  await client.session.prompt({ sessionID, text: `lc-integration-stage-${stage}`, delivery: "queue" }, { signal });
  return waitForTurn(client, sessionID, before.time.idle, signal);
}

function assertTransition(previous: ChatRequest, next: ChatRequest, previousStage: number) {
  const id = readID(previousStage, 1);
  const oldTool = result(previous, id);
  const newTool = result(next, id);
  assert.ok(oldTool && newTool);
  assert.equal(newTool.tool_call_id, oldTool.tool_call_id);
  const index = previous.messages.indexOf(oldTool);
  assert.equal(next.messages.indexOf(newTool), index);
  assert.equal(JSON.stringify(next.messages.slice(0, index)), JSON.stringify(previous.messages.slice(0, index)));
  const full = contentText(oldTool);
  const checkpoint = contentText(newTool);
  const match = checkpoint?.match(archiveMarker);
  assert.ok(full && checkpoint && match?.[2]);
  const prefix = checkpoint.slice(0, match.index);
  assert.equal(JSON.stringify(full.slice(0, prefix.length)), JSON.stringify(prefix));
  for (let recent = 3; recent <= 5; recent++) {
    const recentID = readID(previousStage, recent);
    assert.ok(result(previous, recentID));
    assert.deepEqual(result(next, recentID), result(previous, recentID));
  }
  assert.match(contentText(result(next, readID(previousStage, 2))) ?? "", archiveMarker);
  return { full, checkpoint, offset: Number(match[2]) };
}

async function writePluginFixture(root: string, directory: string, baseURL: string, compactSpans: boolean, reads = 5,
  options: Record<string, unknown> = {},
  modelCost = { input: 0, output: 0, cache: { read: 0, write: 0 } },
  inputCapabilities: readonly string[] = ["text"]) {
  await mkdir(directory);
  const pluginRoot = process.env.OPENCODE_PLUGIN_DIR ?? fileURLToPath(new URL("../", import.meta.url));
  await writeFile(join(directory, "opencode.json"), JSON.stringify({
    model: "local/fixture",
    providers: {
      local: {
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: baseURL },
        models: Object.fromEntries(["fixture", "alternate"].map((id) => [id, {
          capabilities: { tools: true, input: [...inputCapabilities], output: ["text"] }, limit: { context: fixtureContextTokens, output: 4096 },
          type: "chat", cost: [modelCost],
        }])),
      },
    },
    plugins: [{ package: pathToFileURL(pluginRoot).href, options: { compactSpans, archiveDirectory: join(root, "archive"), diagnostics: true, metricsFile: join(root, "metrics.jsonl"), ...options } }],
  }));
  await Promise.all(Array.from({ length: reads }, (_, index) => {
    const content = Array.from({ length: 220 }, (_, line) => `export const fixture_${index}_${line} = "original ${index}:${line} 🔍 ${"sample ".repeat(8)}";`).join("\n");
    return writeFile(join(directory, `fixture-${index + 1}.ts`), content);
  }));
}

test("stock OpenCode applies completed-turn cuts, recalls originals and resumes after native compaction", { timeout: 160_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "opencode-live-compact-integration-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const provider = await scriptedProvider();
  const signal = AbortSignal.any([t.signal, AbortSignal.timeout(145_000)]);
  const directory = join(root, "workspace");
  const profile = join(root, "profile");
  let host: Awaited<ReturnType<typeof startOpenCode>> | undefined;
  try {
    await writePluginFixture(root, directory, provider.baseURL, false);

    host = await startOpenCode({ directory, profile, signal, offline: true });
    await waitForModel(host.client, signal);
    const created = await host.client.session.create({ title: "Offline Live Compact integration", model: { providerID: "local", id: "fixture" } }, { signal });
    const sessionID = created.id;
    const run = async (stage: number, expectedOutcome = "succeeded", id = sessionID) => {
      assert.ok(host);
      const finished = await prompt(host.client, id, stage, signal);
      assert.deepEqual(provider.errors, []);
      assert.equal(finished.outcome, expectedOutcome, `stage ${stage}`);
      const requests = provider.requests.get(stage);
      assert.ok(requests?.length, `stage ${stage} made no primary requests`);
      return requests;
    };

    const first = await run(1);
    const originating = first.at(-1);
    assert.ok(originating);
    assert.equal(first.length, 6);
    for (const request of first) {
      for (let index = 1; index <= 5; index++) {
        const text = contentText(result(request, readID(1, index)));
        if (text) assert.doesNotMatch(text, archiveMarker);
      }
    }
    const second = await run(2);
    const [followUp, retried, afterRecall] = second;
    assert.equal(second.length, 3);
    assert.ok(followUp && retried && afterRecall);
    assert.equal(JSON.stringify(retried.messages), JSON.stringify(followUp.messages));
    const cut = assertTransition(originating, followUp, 1);
    const recalled = JSON.parse(contentText(result(afterRecall, recallID(2))) ?? "null");
    assert.equal(recalled.status, "ok");
    assert.equal(recalled.text, [...cut.full].slice(cut.offset, cut.offset + 33).join(""));
    assert.equal(recalled.nextOffset, cut.offset + 33);
    assert.equal(contentText(result(afterRecall, readID(1, 1))), cut.checkpoint);
    const transcript = await host.client.session.context({ sessionID }, { signal });
    const durable = transcript.find((item) => item.type === "compaction");
    assert.ok(durable?.type === "compaction" && durable.status === "completed");
    assert.equal(durable.metadata?.liveCompact, "replacement-v1");
    const receipt = durable.metadata?.liveCompactReceipt;
    assert.ok(receipt && typeof receipt === "object" && !Array.isArray(receipt));
    assert.equal(receipt.version, 1);
    assert.ok(typeof receipt.beforeTokens === "number" && typeof receipt.afterTokens === "number" &&
      receipt.beforeTokens > receipt.afterTokens && receipt.afterTokens > 0);
    assert.ok(receipt.items && typeof receipt.items === "object" && !Array.isArray(receipt.items) &&
      typeof receipt.items.read === "number" && receipt.items.read > 0);
    assert.ok(Array.isArray(durable.native?.messages));
    // A round protected at the first cut becomes eligible after another tool round.
    assert.match(JSON.stringify(durable.native.messages.find((message) =>
      JSON.stringify(message).includes(readID(1, 3)) && JSON.stringify(message).includes("[Live Compact omitted"))), archiveMarker);
    assert.equal(provider.compactionRequests.length, 0);
    await host.client.session.switchModel({ sessionID, model: { providerID: "local", id: "alternate" } }, { signal });
    const [alternate] = await run(17);
    assert.ok(alternate);
    assert.equal(contentText(result(alternate, readID(1, 1))), cut.full);
    await host.client.session.switchModel({ sessionID, model: { providerID: "local", id: "fixture" } }, { signal });

    await host.close();
    host = await startOpenCode({ directory, profile, signal, offline: true });
    await waitForModel(host.client, signal);
    const [afterRestart] = await run(3);
    assert.ok(afterRestart);
    assert.equal(contentText(result(afterRestart, readID(1, 1))), cut.checkpoint);

    const compacted = await host.client.session.compact({ sessionID, delivery: "queue" }, { signal });
    for (;;) {
      const history = await host.client.session.context({ sessionID }, { signal });
      const marker = history.find((item) => item.id === compacted.id);
      if (marker?.type === "compaction" && marker.status !== "running") {
        assert.equal(marker.status, "completed", JSON.stringify(marker));
        break;
      }
      await delay(200, undefined, { signal });
    }
    assert.equal(provider.compactionRequests.length, 1);
    const afterNative = (await run(4)).at(-1);
    const [resumed, resumedRecall] = await run(5);
    assert.ok(afterNative && resumed && resumedRecall);
    assertTransition(afterNative, resumed, 4);
    assert.equal(provider.compactionRequests.length, 1);
    const oldRecord = JSON.parse(contentText(result(resumedRecall, recallID(5))) ?? "null");
    if (oldRecord.status !== "ok") {
      const inspection = new RecoveryStore({ directory: join(root, "archive"), maxBytes: 64 * 1024 * 1024 });
      try {
        const reference = cut.checkpoint.match(archiveMarker)?.[1];
        assert.ok(reference);
        const archived = await inspection.get(sessionID, reference);
        t.diagnostic(JSON.stringify({ recallAfterNativeCompaction: oldRecord, reference,
          archived: archived ? { active: archived.active, originalMatches: archived.original === cut.full } : null,
          records: (await inspection.list(sessionID)).map(record => ({ reference: record.reference, active: record.active })) }));
      } catch (error) {
        t.diagnostic(`Archive inspection after recall failure: ${String(error)}`);
      } finally {
        await inspection.close();
      }
    }
    assert.equal(oldRecord.status, "ok");
    assert.equal(oldRecord.text, [...cut.full].slice(0, 25).join(""));

    await run(6, "failed");
    const [afterFailure] = await run(7);
    assert.ok(afterFailure);
    for (let index = 1; index <= 5; index++) {
      const text = contentText(result(afterFailure, readID(6, index)));
      assert.ok(text, "failed turn's tool output remains visible");
      assert.doesNotMatch(text, archiveMarker);
    }

    const other = await host.client.session.create({ title: "Unrelated session", model: { providerID: "local", id: "fixture" } }, { signal });
    const [, foreignRecall] = await run(8, "succeeded", other.id);
    assert.ok(foreignRecall);
    assert.equal(JSON.parse(contentText(result(foreignRecall, recallID(8))) ?? "null").status, "unavailable");

    const beforeInterrupt = await host.client.session.get({ sessionID }, { signal });
    await host.client.session.prompt({ sessionID, text: "lc-integration-stage-9", delivery: "queue" }, { signal });
    while ((provider.requests.get(9)?.length ?? 0) < 6) await delay(100, undefined, { signal });
    await host.client.session.interrupt({ sessionID }, { signal });
    const interrupted = await waitForTurn(host.client, sessionID, beforeInterrupt.time.idle, signal);
    assert.equal(interrupted.outcome, "interrupted");
    const [afterInterrupt] = await run(10);
    assert.ok(afterInterrupt);
    for (let index = 1; index <= 5; index++) {
      const text = contentText(result(afterInterrupt, readID(9, index)));
      assert.ok(text, "interrupted turn's completed tool result remains visible");
      assert.doesNotMatch(text, archiveMarker);
    }
    const proseSession = await host.client.session.create({ title: "Older prose", model: { providerID: "local", id: "fixture" } }, { signal });
    await run(18, "succeeded", proseSession.id);
    const [unmodified] = await run(19, "succeeded", proseSession.id);
    const [shortened] = await run(20, "succeeded", proseSession.id);
    const originalProse = unmodified?.messages.find(message => contentText(message)?.startsWith("Paragraph 0:"));
    const compactProse = shortened?.messages.find(message => contentText(message)?.startsWith("Paragraph 0:"));
    assert.ok(originalProse && compactProse);
    const proseTokens = estimateTokens(contentText(originalProse) ?? "");
    assert.ok(proseTokens >= 20_000 && proseTokens <= 32_000,
      `the prose fixture itself must cross the default context gate without exceeding the source limit: ${proseTokens}`);
    assert.equal(compactProse.role, "assistant");
    if (!archiveMarker.test(contentText(compactProse) ?? "")) {
      const history = await host.client.session.context({ sessionID: proseSession.id }, { signal });
      const metrics = (await readFile(join(root, "metrics.jsonl"), "utf8")).trim().split("\n")
        .map(line => JSON.parse(line)).filter(row => row.sessionID === proseSession.id);
      t.diagnostic(JSON.stringify({ proseHistory: history, proseMetrics: metrics }, (_key, value) =>
        typeof value === "string" && value.length > 240 ? `${value.slice(0, 160)}… (${value.length} characters)` : value));
    }
    assert.match(contentText(compactProse) ?? "", archiveMarker);
    assert.ok((contentText(originalProse)?.length ?? 0) > (contentText(compactProse)?.length ?? 0));
    const statusRequests = await run(21, "succeeded", proseSession.id);
    const status = JSON.parse(contentText(result(statusRequests.at(-1)!, "call_lc_status")) ?? "null");
    assert.equal(status.planning.event, "planning");
    assert.equal(typeof status.planning.reason, "string");
    assert.ok(status.totals && typeof status.totals === "object" && !Array.isArray(status.totals));
    assert.ok(status.archive && typeof status.archive === "object" && !Array.isArray(status.archive));
    assert.ok(!JSON.stringify(status).includes("Paragraph 0:"), "status must not expose transcript content");

    const searchRequests = await run(recallSearchStage);
    assert.equal(searchRequests.length, 3);
    const search = JSON.parse(contentText(result(searchRequests.at(-1)!, recallID(recallSearchStage))) ?? "null");
    assert.equal(search.status, "ok");
    assert.equal(search.reference, cut.checkpoint.match(archiveMarker)?.[1]);
    assert.equal(search.query, "original 0:0 🔍");
    assert.equal(search.offset, search.matchOffset);
    assert.ok(search.text.startsWith("original 0:0 🔍"));
    assert.ok(search.nextQueryOffset > search.matchOffset);
    const nextSearch = JSON.parse(contentText(result(searchRequests.at(-1)!, recallSearchNextID(recallSearchStage))) ?? "null");
    assert.equal(nextSearch.status, "no_match");
    assert.equal(nextSearch.reference, search.reference);
    assert.equal(nextSearch.query, search.query);
    assert.equal(nextSearch.offset, search.nextQueryOffset);
  } catch (error) {
    const details = [];
    for (const file of await readdir(profile).catch(() => [] as string[])) {
      if (!/^server-\d+\.log$/.test(file)) continue;
      details.push((await readFile(join(profile, file), "utf8")).slice(-4000));
    }
    const metrics = await readFile(join(root, "metrics.jsonl"), "utf8").catch(() => "");
    if (metrics) details.push(metrics.slice(-2500));
    if (details.some(Boolean)) t.diagnostic(details.join("\n"));
    throw error;
  } finally {
    await host?.close();
    await provider.close();
  }
});

test("stock OpenCode persists an early cut despite a long protected suffix without another model call", { timeout: 90_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "opencode-live-compact-span-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const provider = await scriptedProvider(true);
  const signal = AbortSignal.any([t.signal, AbortSignal.timeout(85_000)]);
  const directory = join(root, "workspace");
  let host: Awaited<ReturnType<typeof startOpenCode>> | undefined;
  let store: RecoveryStore | undefined;
  try {
    // Advertised prices are fixture data; every provider request stays offline.
    // These rates made a suffix longer than the savings fail the former eight-request payback gate.
    await writePluginFixture(root, directory, provider.baseURL, true, 5, {},
      { input: 0.1, output: 0.1, cache: { read: 0.01, write: 0.125 } });
    host = await startOpenCode({ directory, profile: join(root, "profile"), signal, offline: true });
    const { client } = host;
    await waitForModel(client, signal);
    const session = await client.session.create({ title: "Completed span", model: { providerID: "local", id: "fixture" } }, { signal });
    assert.equal((await prompt(client, session.id, 1, signal)).outcome, "succeeded");
    const original = provider.requests.get(1)?.at(-1);
    assert.ok(original);
    const reportedInput = Math.ceil(JSON.stringify(original.messages).length / 4);
    assert.ok(reportedInput >= 20_000, `fixture should cross the default early threshold: ${reportedInput}`);
    assert.ok(reportedInput < fixtureContextTokens / 2, `cut must happen well before 80% capacity: ${reportedInput}`);
    const atTurnEnd = await client.session.context({ sessionID: session.id }, { signal });
    assert.ok(atTurnEnd.some(entry => entry.type === "compaction" && entry.status === "completed" &&
      entry.metadata?.liveCompact === "replacement-v1" && Array.isArray(entry.native?.messages)),
    "the replacement must already be persisted before submitting the next user turn");
    assert.equal(provider.requests.get(1)?.length, 6, "only the five reads and final answer should call the provider");
    assert.equal(provider.compactionRequests.length, 0, "local maintenance must not request a model summary");
    t.diagnostic(`Persisted turn-end cut at ${reportedInput} scripted input tokens (${(100 * reportedInput / fixtureContextTokens).toFixed(1)}% of the window), before the next prompt.`);
    assert.equal((await prompt(client, session.id, 2, signal)).outcome, "succeeded");
    assert.deepEqual(provider.errors, []);
    const [next, retry, recalled] = provider.requests.get(2) ?? [];
    assert.ok(next && retry && recalled);
    assert.deepEqual(next.messages, retry.messages);
    const start = original.messages.findIndex(message => message.tool_calls?.some(call => call.id === readID(1, 1)));
    const marker = next.messages.findIndex(message => contentText(message)?.startsWith("[Live Compact completed span"));
    assert.ok(start >= 0);
    assert.equal(marker, start + 1);
    const protectedStart = original.messages.findIndex(message => message.tool_calls?.some(call => call.id === readID(1, 3)));
    assert.ok(protectedStart > start);
    assert.ok(JSON.stringify(original.messages.slice(protectedStart)).length >
      JSON.stringify(original.messages.slice(start, protectedStart)).length,
    "the protected suffix must be longer than the entire shortened span, preventing eight-request cache payback");
    assert.deepEqual(next.messages.slice(0, marker), original.messages.slice(0, marker));
    assert.equal(next.messages.filter(message => contentText(message)?.startsWith("[Live Compact completed span")).length, 2);
    assert.equal(next.messages[marker]?.role, "tool");
    for (const index of [1, 2]) {
      const id = readID(1, index);
      const before = result(original, id);
      const after = result(next, id);
      assert.ok(before && after);
      assert.match(contentText(after) ?? "", /^\[Live Compact completed span/);
      assert.ok((contentText(after)?.length ?? 0) < (contentText(before)?.length ?? 0));
      assert.equal(next.messages.indexOf(after), original.messages.indexOf(before));
      const call = (message: ChatMessage) => message.tool_calls?.some(call => call.id === id);
      assert.deepEqual(next.messages.find(call), original.messages.find(call));
    }
    for (const index of [3, 4, 5]) {
      assert.deepEqual(result(next, readID(1, index)), result(original, readID(1, index)));
    }
    const payload = JSON.parse(contentText(result(recalled, recallID(2))) ?? "null");
    assert.equal(payload.status, "ok");
    store = new RecoveryStore({ directory: join(root, "archive"), maxBytes: 64 * 1024 * 1024 });
    const archive = await store.get(session.id, payload.reference);
    assert.ok(archive);
    const archived = JSON.parse(archive.original);
    assert.equal(archived.length, 4);
    assert.equal(archived[1].content[0].result.value, contentText(result(original, readID(1, 1))));
    assert.equal(archived[3].content[0].result.value, contentText(result(original, readID(1, 2))));
    assert.equal(payload.text, [...archive.original].slice(0, 33).join(""));
    assert.equal(payload.nextOffset, 33);
    assert.equal(provider.compactionRequests.length, 0);
  } finally {
    await store?.close();
    await host?.close();
    await provider.close();
  }
});

test("stock OpenCode keeps complete outputs and makes no summary request when backup fails", { timeout: 160_000 }, async (t) => {
  for (const mode of ["capacity", "filesystem"] as const) await t.test(mode, async () => {
    const root = await mkdtemp(join(tmpdir(), "opencode-live-compact-backup-"));
    const provider = await scriptedProvider(true);
    const directory = join(root, "workspace");
    const signal = AbortSignal.any([t.signal, AbortSignal.timeout(70_000)]);
    let host: Awaited<ReturnType<typeof startOpenCode>> | undefined;
    try {
      if (mode === "filesystem") await writeFile(join(root, "archive"), "This file prevents archive directory creation.");
      await writePluginFixture(root, directory, provider.baseURL, true, 5,
        mode === "capacity" ? { archiveMaxBytes: 1024 } : {});
      host = await startOpenCode({ directory, profile: join(root, "profile"), signal, offline: true });
      await waitForModel(host.client, signal);
      const session = await host.client.session.create({ model: { providerID: "local", id: "fixture" } }, { signal });
      assert.equal((await prompt(host.client, session.id, 1, signal)).outcome, "succeeded");
      const original = provider.requests.get(1)?.at(-1);
      assert.ok(original);
      const history = await host.client.session.context({ sessionID: session.id }, { signal });
      assert.equal(history.some(entry => entry.type === "compaction"), false, "failed backup must not queue maintenance");
      assert.equal((await prompt(host.client, session.id, 3, signal)).outcome, "succeeded");
      const followUp = provider.requests.get(3)?.[0];
      assert.ok(followUp);
      assert.equal(JSON.stringify(followUp.messages.slice(0, original.messages.length)), JSON.stringify(original.messages));
      for (let index = 1; index <= 5; index++) {
        assert.deepEqual(result(followUp, readID(1, index)), result(original, readID(1, index)));
        assert.doesNotMatch(contentText(result(followUp, readID(1, index))) ?? "", archiveMarker);
      }
      assert.deepEqual(provider.errors, []);
      assert.equal(provider.compactionRequests.length, 0);
    } finally {
      await host?.close();
      await provider.close();
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    }
  });
});

test("stock OpenCode admits small mixed reasoning/tool spans and preserves exact native pairs", { timeout: 90_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "opencode-live-compact-batch-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const provider = await scriptedProvider(true, 10, true);
  const signal = AbortSignal.any([t.signal, AbortSignal.timeout(85_000)]);
  const directory = join(root, "workspace");
  let host: Awaited<ReturnType<typeof startOpenCode>> | undefined;
  let store: RecoveryStore | undefined;
  try {
    await writePluginFixture(root, directory, provider.baseURL, true, 10);
    // Seven individually ineligible outputs combine into a useful span. The
    // three larger protected reads keep the default 20,000-token gate active.
    await Promise.all(Array.from({ length: 7 }, (_, index) => writeFile(join(directory, `fixture-${index + 1}.ts`),
      Array.from({ length: 24 }, (_, line) => `export const short_${index}_${line} = "original ${index}:${line} 🔍 ${"sample ".repeat(8)}";`).join("\n"))));
    host = await startOpenCode({ directory, profile: join(root, "profile"), signal, offline: true });
    await waitForModel(host.client, signal);
    const session = await host.client.session.create({ model: { providerID: "local", id: "fixture" } }, { signal });
    assert.equal((await prompt(host.client, session.id, 1, signal)).outcome, "succeeded");
    const original = provider.requests.get(1)?.at(-1);
    assert.ok(original);
    assert.equal(provider.requests.get(1)?.length, 11, "only ten reads and a final answer should call the provider");
    for (const request of provider.requests.get(1) ?? []) for (let index = 1; index <= 10; index++) {
      const text = contentText(result(request, readID(1, index)));
      if (text) assert.doesNotMatch(text, /\[Live Compact (?:omitted|completed span)/,
        "the originating model turn must see every result in full");
    }
    for (let index = 1; index <= 7; index++) {
      const text = contentText(result(original, readID(1, index)));
      assert.ok(text);
      assert.ok(estimateTokens(text) < 1_000, `read ${index} is below the individual source-size floor`);
    }
    const atTurnEnd = await host.client.session.context({ sessionID: session.id }, { signal });
    const durable = atTurnEnd.find(entry => entry.type === "compaction" && entry.status === "completed" &&
      entry.metadata?.liveCompact === "replacement-v1");
    assert.ok(durable?.type === "compaction" && durable.status === "completed" && Array.isArray(durable.native?.messages),
      "the mixed span must be durable before the next prompt");
    const native = durable.native.messages as unknown as SessionContext["messages"];
    const shortened = native.flatMap(message => message.content.filter(part =>
      part.type === "tool-result" && part.result.type === "text" && typeof part.result.value === "string" &&
      part.result.value.startsWith("[Live Compact completed span")));
    assert.equal(shortened.length, 7);
    const references = shortened.map(part => part.type === "tool-result" && part.result.type === "text" && typeof part.result.value === "string"
      ? part.result.value.match(/ reference (lc1_[0-9a-f]{32}) and offset 0 /)?.[1] : undefined);
    assert.ok(references[0]);
    const uniqueReferences = [...new Set(references)];
    assert.equal(uniqueReferences.length, 2, "the two selected spans each share an exact-source archive");
    store = new RecoveryStore({ directory: join(root, "archive"), maxBytes: 64 * 1024 * 1024 });
    const archives = await Promise.all(uniqueReferences.map(async reference => {
      assert.ok(reference && store);
      const archive = await store.get(session.id, reference);
      assert.ok(archive);
      return archive;
    }));
    let archivedMessages = 0;
    for (const archive of archives) {
      const archived = JSON.parse(archive.original) as SessionContext["messages"];
      assert.ok(archived.length >= 4, "each admitted span combines at least two individually ineligible outputs");
      const sourceTokens = archived.reduce((sum, message) => sum + message.content.reduce((total, part) =>
        total + (part.type === "tool-result" && part.result.type === "text" && typeof part.result.value === "string"
          ? estimateTokens(part.result.value) : 0), 0), 0);
      assert.ok(sourceTokens >= 1_000, "each cut reaches the source floor without crediting preserved reasoning or calls");
      archivedMessages += archived.length;
      const nativeStart = native.findIndex(message => message.role === "assistant" && message.id === archived[0]?.id);
      assert.ok(nativeStart >= 0);
      for (const [index, before] of archived.entries()) {
        const after = native[nativeStart + index];
        assert.ok(after);
        if (before.role === "assistant") {
          const call = before.content.find(part => part.type === "tool-call");
          const reasoning = before.content.find(part => part.type === "reasoning");
          assert.ok(call?.type === "tool-call" && reasoning?.type === "reasoning",
            "the stock host must present reasoning and tool calls in the same native message");
          assert.equal(reasoning.text, reasoningText(call.id));
          assert.ok(Object.values(reasoning.providerMetadata ?? {}).some(value => value.reasoningField === "reasoning_content"),
            "the host reasoning metadata must be exercised");
          assert.deepEqual(after, before, "reasoning, tool calls, identifiers and provider metadata remain exact");
        } else {
          assert.equal(before.role, "tool");
          const part = before.content[0];
          const replacement = after.content[0];
          assert.ok(part?.type === "tool-result" && part.result.type === "text" &&
            replacement?.type === "tool-result" && replacement.result.type === "text");
          assert.equal(part.result.value, contentText(result(original, part.id)), "the archive contains the exact original output");
          assert.deepEqual(after, { ...before, content: [{ ...part, result: { ...part.result, value: replacement.result.value } }] },
            "only the result text changes; the result identity and metadata remain exact");
        }
      }
    }
    assert.equal(archivedMessages, 14, "the archives retain all seven assistant/result pairs exactly once");
    const metrics = (await readFile(join(root, "metrics.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
    const admitted = metrics.find(row => row.event === "planning" && row.reason === "admitted");
    assert.ok(admitted && admitted.contextTokens >= 20_000, "the default early threshold must remain active");
    assert.equal(admitted.alternatives.individual.sizeValidCandidates, 0);
    assert.ok(admitted.alternatives.spans.sizeValidCandidates > 0);
    assert.equal(admitted.strategy, "spans");
    const replacement = metrics.find(row => row.event === "replacement");
    assert.ok(replacement?.estimatedSavedTokens > 0, "the replacement must still reduce estimated context");
    assert.equal(replacement.count, archives.length);
    assert.equal(provider.compactionRequests.length, 0);
    assert.equal((await prompt(host.client, session.id, 2, signal)).outcome, "succeeded");
    assert.deepEqual(provider.errors, []);
    const [next, retry, recalled] = provider.requests.get(2) ?? [];
    assert.ok(next && retry && recalled);
    assert.deepEqual(next.messages, retry.messages);
    const checkpoints = next.messages.filter(message => contentText(message)?.startsWith("[Live Compact completed span"));
    assert.equal(checkpoints.length, 7);
    const first = next.messages.indexOf(checkpoints[0]!);
    assert.equal(JSON.stringify(next.messages.slice(0, first)), JSON.stringify(original.messages.slice(0, first)));
    let saved = 0;
    for (let index = 1; index <= 10; index++) {
      const id = readID(1, index);
      const call = (message: ChatMessage) => message.tool_calls?.some(call => call.id === id);
      const originalCall: ChatMessage | undefined = original.messages.find(call);
      assert.equal(originalCall?.reasoning_content, reasoningText(id));
      assert.deepEqual(next.messages.find(call), originalCall);
      const before = result(original, id);
      const after = result(next, id);
      assert.ok(before && after);
      assert.equal(next.messages.indexOf(after), original.messages.indexOf(before));
      assert.deepEqual(after, { ...before, content: after.content });
      saved += estimateTokens(contentText(before) ?? "") - estimateTokens(contentText(after) ?? "");
    }
    assert.ok(saved > 0);
    for (const index of [8, 9, 10]) assert.deepEqual(result(next, readID(1, index)), result(original, readID(1, index)));
    const payload = JSON.parse(contentText(result(recalled, recallID(2))) ?? "null");
    const archive = archives[0]!;
    assert.equal(payload.status, "ok");
    assert.equal(payload.reference, archive.reference);
    assert.equal(payload.text, [...archive.original].slice(0, 33).join(""));
    assert.equal(payload.nextOffset, 33);
    t.diagnostic(`Preserved seven reasoning/tool pairs; ${saved} net tokens saved with zero individually admissible outputs.`);
    assert.equal(provider.compactionRequests.length, 0);
  } finally {
    await store?.close();
    await host?.close();
    await provider.close();
  }
});

test("stock OpenCode admits 1,000-token sources even when net savings are below 1,000", { timeout: 160_000 }, async (t) => {
  for (const strategy of ["spans", "individual"] as const) await t.test(strategy, async () => {
    const root = await mkdtemp(join(tmpdir(), "opencode-live-compact-source-floor-"));
    const compactSpans = strategy === "spans";
    const provider = await scriptedProvider(compactSpans, 5, true);
    const signal = AbortSignal.any([t.signal, AbortSignal.timeout(70_000)]);
    const directory = join(root, "workspace");
    let host: Awaited<ReturnType<typeof startOpenCode>> | undefined;
    let store: RecoveryStore | undefined;
    try {
      await writePluginFixture(root, directory, provider.baseURL, compactSpans);
      // Only the first two outputs are old enough to cut. Their source reaches
      // 1K tokens, but keeping excerpts and recall markers saves less than 1K.
      await Promise.all([0, 1].map(index => writeFile(join(directory, `fixture-${index + 1}.ts`),
        Array.from({ length: 24 }, (_, line) =>
          `export const small_${index}_${line} = "original ${index}:${line} 🔍 ${"sample ".repeat(compactSpans ? 6 : index === 0 ? 17 : 0)}";`).join("\n"))));
      host = await startOpenCode({ directory, profile: join(root, "profile"), signal, offline: true });
      await waitForModel(host.client, signal);
      const session = await host.client.session.create({ model: { providerID: "local", id: "fixture" } }, { signal });
      assert.equal((await prompt(host.client, session.id, 1, signal)).outcome, "succeeded");
      const original = provider.requests.get(1)?.at(-1);
      assert.ok(original);
      assert.equal(provider.requests.get(1)?.length, 6);
      for (const request of provider.requests.get(1) ?? []) for (let index = 1; index <= 5; index++) {
        const text = contentText(result(request, readID(1, index)));
        if (text) assert.doesNotMatch(text, /\[Live Compact (?:omitted|completed span)/);
      }
      const source = [1, 2].map(index => contentText(result(original, readID(1, index))));
      assert.ok(source[0] && source[1]);
      const sourceTokens = compactSpans ? estimateTokens(source[0]) + estimateTokens(source[1]) : estimateTokens(source[0]);
      assert.ok(sourceTokens >= 1_000);
      if (compactSpans) assert.ok(source.every(text => estimateTokens(text!) < 1_000));
      else assert.ok(estimateTokens(source[1]) < 1_000);
      const history = await host.client.session.context({ sessionID: session.id }, { signal });
      const durable = history.find(entry => entry.type === "compaction" && entry.status === "completed" &&
        entry.metadata?.liveCompact === "replacement-v1");
      assert.ok(durable?.type === "compaction" && durable.status === "completed" && Array.isArray(durable.native?.messages),
        "a cut with sub-1K savings must already be durable at the completed-turn boundary");
      const metrics = (await readFile(join(root, "metrics.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
      const admitted = metrics.find(row => row.event === "planning" && row.reason === "admitted");
      assert.ok(admitted?.contextTokens >= 20_000);
      assert.equal(admitted.strategy, strategy);
      const replacement = metrics.find(row => row.event === "replacement");
      assert.equal(replacement?.count, 1);
      assert.ok(replacement.estimatedSavedTokens > 0 && replacement.estimatedSavedTokens < 1_000);
      assert.equal(provider.compactionRequests.length, 0);

      assert.equal((await prompt(host.client, session.id, 2, signal)).outcome, "succeeded");
      assert.deepEqual(provider.errors, []);
      const [next, retry, recalled] = provider.requests.get(2) ?? [];
      assert.ok(next && retry && recalled);
      assert.deepEqual(next.messages, retry.messages);
      const firstTool = result(original, readID(1, 1));
      assert.ok(firstTool);
      const first = original.messages.indexOf(firstTool);
      assert.equal(JSON.stringify(next.messages.slice(0, first)), JSON.stringify(original.messages.slice(0, first)));
      let saved = 0;
      for (let index = 1; index <= 5; index++) {
        const id = readID(1, index), before = result(original, id), after = result(next, id);
        assert.ok(before && after);
        assert.equal(next.messages.indexOf(after), original.messages.indexOf(before));
        assert.deepEqual(after, { ...before, content: after.content });
        const call = (message: ChatMessage) => message.tool_calls?.some(entry => entry.id === id);
        assert.equal(original.messages.find(call)?.reasoning_content, reasoningText(id));
        assert.deepEqual(next.messages.find(call), original.messages.find(call));
        const oldText = contentText(before)!, newText = contentText(after)!;
        if (index <= (compactSpans ? 2 : 1)) {
          assert.ok(estimateTokens(newText) < estimateTokens(oldText));
          assert.ok(Buffer.byteLength(JSON.stringify(newText)) < Buffer.byteLength(JSON.stringify(oldText)));
        } else assert.deepEqual(after, before, "below-floor and recent outputs remain unchanged");
        saved += estimateTokens(oldText) - estimateTokens(newText);
      }
      assert.equal(saved, replacement.estimatedSavedTokens);
      assert.ok(saved > 0 && saved < 1_000, `expected a positive sub-1K cut, received ${saved}`);
      const payload = JSON.parse(contentText(result(recalled, recallID(2))) ?? "null");
      assert.equal(payload.status, "ok");
      store = new RecoveryStore({ directory: join(root, "archive"), maxBytes: 64 * 1024 * 1024 });
      const archive = await store.get(session.id, payload.reference);
      assert.ok(archive);
      const offset = compactSpans ? 0 : Number(contentText(result(next, readID(1, 1)))?.match(archiveMarker)?.[2]);
      assert.equal(payload.text, [...archive.original].slice(offset, offset + 33).join(""));
      assert.equal(payload.nextOffset, offset + 33);
      assert.equal(provider.compactionRequests.length, 0);
      t.diagnostic(`${strategy}: ${sourceTokens} source tokens, ${saved} net tokens saved, with default completion and protection thresholds.`);
    } finally {
      await store?.close();
      await host?.close();
      await provider.close();
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    }
  });
});

test("stock OpenCode can persist an idle replacement window without a model call", { timeout: 120_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "opencode-native-window-integration-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const provider = await scriptedProvider();
  const directory = join(root, "workspace");
  const profile = join(root, "profile");
  const signal = AbortSignal.any([t.signal, AbortSignal.timeout(110_000)]);
  let host: Awaited<ReturnType<typeof startOpenCode>> | undefined;
  try {
    const fixture = join(directory, "window-probe");
    await mkdir(fixture, { recursive: true });
    await copyFile(new URL("./native-window.fixture.ts", import.meta.url), join(fixture, "index.ts"));
    const model = { capabilities: { tools: true, input: ["text"], output: ["text"] }, limit: { context: 131_072, output: 131_072 } };
    await writeFile(join(directory, "opencode.json"), JSON.stringify({
      model: "local/fixture",
      providers: { local: { package: "@opencode/ai/providers/openai-compatible", settings: { baseURL: provider.baseURL }, models: { fixture: model, alternate: model } } },
      plugins: ["./window-probe"],
    }));
    await Promise.all(Array.from({ length: 5 }, (_, index) => {
      const lines = Array.from({ length: 220 }, (_, line) => `export const row_${index}_${line} = "source ${index}:${line} ${"sample ".repeat(10)}";`);
      return writeFile(join(directory, `fixture-${index + 1}.ts`), lines.join("\n"));
    }));
    host = await startOpenCode({ directory, profile, signal, offline: true });
    const { client } = host;
    await waitForModel(client, signal);
    const selected = { providerID: "local", id: "fixture" };
    const create = async (title: string) => (await client.session.create({ title, model: selected }, { signal })).id;
    const run = async (sessionID: string, stage: number) => {
      const finished = await prompt(client, sessionID, stage, signal);
      assert.deepEqual(provider.errors, []);
      assert.equal(finished.outcome, "succeeded", `stage ${stage}`);
      const requests = provider.requests.get(stage);
      assert.ok(requests?.length);
      return requests;
    };
    const checkpoint = async (sessionID: string) => {
      const history = await client.session.context({ sessionID }, { signal });
      const marker = history[0];
      assert.ok(marker?.type === "compaction" && marker.status === "completed", `no durable replacement: ${history.map((item) => item.type).join(", ")}`);
      assert.equal(marker.metadata?.fixtureReplacement, marker.id);
      assert.equal(marker.reason, "manual");
      assert.equal(marker.model?.providerID, selected.providerID);
      assert.equal(marker.model?.id, selected.id);
      assert.ok(Array.isArray(marker.native?.messages));
      return marker.id;
    };
    const assertReplacement = (stage: number, before: ChatRequest, after: ChatRequest) => {
      const toolID = readID(stage, 1);
      const original = result(before, toolID);
      const rewritten = result(after, toolID);
      assert.ok(original && rewritten);
      const position = before.messages.indexOf(original);
      assert.equal(after.messages.indexOf(rewritten), position);
      assert.equal(JSON.stringify(after.messages.slice(0, position)), JSON.stringify(before.messages.slice(0, position)));
      const full = contentText(original);
      const shortened = contentText(rewritten);
      assert.ok(full && shortened);
      assert.ok(shortened.endsWith("\n[Fixture replacement]"));
      assert.ok(full.startsWith(shortened.slice(0, -"[Fixture replacement]".length)));
      assert.ok(shortened.length < full.length);
      for (const index of [3, 4, 5]) assert.deepEqual(result(after, readID(stage, index)), result(before, readID(stage, index)));
      return full;
    };

    const treatment = await create("Shortened replacement window");
    const initial = await run(treatment, 11);
    assert.equal(initial.length, 6);
    assert.equal(provider.compactionRequests.length, 0);
    const firstCheckpoint = await checkpoint(treatment);
    const [firstReplay] = await run(treatment, 12);
    const original = initial.at(-1);
    assert.ok(original && firstReplay);
    const full = assertReplacement(11, original, firstReplay);

    const control = await create("Full replacement window");
    await run(control, 15);
    await checkpoint(control);
    const [fullReplay] = await run(control, 16);
    assert.ok(fullReplay);
    assert.equal(contentText(result(fullReplay, readID(15, 1))), full);
    const shortAllowance = firstReplay.max_tokens ?? firstReplay.max_completion_tokens;
    const fullAllowance = fullReplay.max_tokens ?? fullReplay.max_completion_tokens;
    assert.ok(shortAllowance && fullAllowance && shortAllowance > fullAllowance, `expected more native output room after replacement: ${shortAllowance} vs ${fullAllowance}`);
    assert.equal(provider.compactionRequests.length, 0);

    await client.session.switchModel({ sessionID: treatment, model: { providerID: "local", id: "alternate" } }, { signal });
    const [alternate] = await run(treatment, 17);
    assert.ok(alternate);
    assert.equal(contentText(result(alternate, readID(11, 1))), full);
    await client.session.switchModel({ sessionID: treatment, model: selected }, { signal });

    const manual = await client.session.compact({ sessionID: treatment }, { signal });
    for (;;) {
      const history = await client.session.context({ sessionID: treatment }, { signal });
      const marker = history.find((item) => item.id === manual.id);
      if (marker?.type === "compaction" && marker.status !== "running") {
        assert.equal(marker.status, "completed", JSON.stringify(marker));
        assert.equal(marker.metadata?.fixtureReplacement, undefined);
        break;
      }
      await delay(200, undefined, { signal });
    }
    assert.equal(provider.compactionRequests.length, 1);
    const next = (await run(treatment, 13)).at(-1);
    const nextCheckpoint = await checkpoint(treatment);
    assert.notEqual(nextCheckpoint, firstCheckpoint);
    const [nextReplay] = await run(treatment, 14);
    assert.ok(next && nextReplay);
    assertReplacement(13, next, nextReplay);
    assert.equal(provider.compactionRequests.length, 1);
  } finally {
    await host?.close();
    await provider.close();
  }
});

test("stock OpenCode shell produces recoverable Node and TypeScript failure cards", { timeout: 75_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "lc-shell-reports-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const provider = await scriptedProvider();
  const directory = join(root, "workspace");
  const signal = AbortSignal.any([t.signal, AbortSignal.timeout(65_000)]);
  let host: Awaited<ReturnType<typeof startOpenCode>> | undefined;
  try {
    await writePluginFixture(root, directory, provider.baseURL, false, 0, { protectedToolRounds: 0, minimumContextTokens: 1 });
    await writeFile(join(directory, "sample.mjs"), [
      "import {test} from 'node:test';",
      "for (let i=0;i<42;i++) test('unit '+i,()=>{});",
      "test('broken sample',()=>{throw new Error('preserve this failure')});",
    ].join("\n"));
    await writeFile(join(directory, "source.ts"), "export const first: string = 12;");
    await writeFile(join(directory, "tsconfig.json"), JSON.stringify({ compilerOptions: { target: "esnext", types: [] }, files: ["source.ts"] }));
    host = await startOpenCode({ directory, profile: join(root, "profile"), signal, offline: true,
      toolPaths: [fileURLToPath(new URL("../node_modules/.bin", import.meta.url))] });
    await waitForModel(host.client, signal);
    for (const [stage, id, expected] of [[22, "call_tap", "preserve this failure"], [24, "call_tsc", "source.ts(1,14): error TS2322"]] as const) {
      const session = await host.client.session.create({ title: "Shell reports", model: { providerID: "local", id: "fixture" },
        permissions: [{ action: "shell", resource: "*", effect: "allow" }] }, { signal });
      assert.equal((await prompt(host.client, session.id, stage, signal)).outcome, "succeeded");
      assert.deepEqual(provider.errors, []);
      const original = provider.requests.get(stage)!.at(-1)!;
      assert.equal((await prompt(host.client, session.id, stage+1, signal)).outcome, "succeeded");
      const next = provider.requests.get(stage+1)![0]!;
      const before = contentText(result(original, id))!, after = contentText(result(next, id))!;
      const details = JSON.stringify({ id, version: host.version, first: before?.slice(0, 100), last: before?.slice(-100), after: after?.slice(0, 250) });
      assert.ok(before?.includes(expected), details);
      // 2.2.6 与 2.6.7 的退出提示分别使用两种固定格式，且替换后必须原样保留。
      const notice = /(?:^|\n)(Exited with code ([12])|Exit code: ([12]))$/.exec(before);
      const exitNotice = notice?.[1];
      const exit = notice?.[2] ?? notice?.[3];
      assert.ok(exit && exitNotice && (id === "call_tsc" || exit === "1"), details);
      assert.ok(after?.endsWith(exitNotice), details);
      assert.ok(after?.includes("Host exit " + exit) && after.includes(expected) && after.length < before.length, details);
      assert.match(after, /live_compact_recall/);
    }
    assert.equal(provider.compactionRequests.length, 0);
  } finally { await host?.close(); await provider.close(); }
});

test("stock OpenCode L1 ingress shortens the first visible result, supports find and exact recall, and preserves originals on backup failure", { timeout: 160_000 }, async (t) => {
  const provider = await scriptedProvider();
  const ingressLines = Array.from({ length: 28 }, (_, index) =>
    index === 15 ? `export const marker = "${ingressQuery}";`
      : `export const ingress_${index} = "offline fixture sample payload";`);
  const ingressOriginal = [
    `Read file ingress-fixture.txt, lines 1-${ingressLines.length}`,
    ...ingressLines.map((line, index) => `${index + 1}: ${line}`),
  ].join("\n");
  const ingressLargeLines = Array.from({ length: 400 }, (_, index) =>
    index === 200 ? `export const target = "${ingressLargeQuery}";`
      : `export const wide_${index} = "${"large-fixture-payload-".repeat(3)}";`);
  const ingressLargeOriginal = [
    `Read file ingress-large-fixture.ts, lines 1-${ingressLargeLines.length}`,
    ...ingressLargeLines.map((line, index) => `${index + 1}: ${line}`),
  ].join("\n");
  try {
    await t.test("success path", { timeout: 80_000 }, async (t) => {
      const root = await mkdtemp(join(tmpdir(), "lc-ingress-host-"));
      t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
      const directory = join(root, "workspace");
      const signal = AbortSignal.any([t.signal, AbortSignal.timeout(75_000)]);
      let host: Awaited<ReturnType<typeof startOpenCode>> | undefined;
      try {
        assert.ok([...ingressOriginal].length <= 2_048, "fixture must fit into one recall page");
        assert.ok(estimateTokens(ingressOriginal) >= 200, "fixture must cross the ingress threshold");
        await writePluginFixture(root, directory, provider.baseURL, false, 0,
          { ingress: true, ingressMinimumTokens: 200 });
        await writeFile(join(directory, "ingress-fixture.txt"), ingressLines.join("\n"));
        host = await startOpenCode({ directory, profile: join(root, "profile"), signal, offline: true });
        await waitForModel(host.client, signal);
        const session = await host.client.session.create({
          title: "L1 ingress", model: { providerID: "local", id: "fixture" },
        }, { signal });
        assert.equal((await prompt(host.client, session.id, ingressStage, signal)).outcome, "succeeded");
        assert.deepEqual(provider.errors, []);
        const requests = provider.requests.get(ingressStage);
        assert.ok(requests);
        assert.equal(requests.length, 6, "read, find by callID, find by query, recall, status and final answer");
        const [beforeTool, firstVisible, afterFindCall, afterFindQuery, afterRecall, afterStatus] = requests;
        assert.ok(beforeTool && firstVisible && afterFindCall && afterFindQuery && afterRecall && afterStatus);
        assert.equal(result(beforeTool, ingressReadID), undefined);

        const visible = contentText(result(firstVisible, ingressReadID));
        assert.ok(visible, "the first model-visible request after read must contain its result");
        const marker = visible.match(archiveMarker);
        assert.ok(marker?.[1], `expected an ingress checkpoint marker: ${visible.slice(0, 200)}`);
        const reference = marker[1];
        assert.ok(visible.length < ingressOriginal.length);
        assert.ok(estimateTokens(visible) < estimateTokens(ingressOriginal));
        assert.equal(visible.includes(ingressQuery), false, "omitted middle line must not reach the first visible view");
        assert.match(visible, /^Read file ingress-fixture\.txt, lines 1-28\n/);
        assert.ok(visible.includes("from this inbound tool result"));
        assert.equal(visible.includes("historical"), false);
        for (const request of requests.slice(1)) {
          assert.equal(contentText(result(request, ingressReadID)), visible,
            "later steps must keep the same shortened tool result");
        }

        const foundCall = JSON.parse(contentText(result(afterFindCall, ingressFindCallID)) ?? "null");
        assert.equal(foundCall.status, "ok");
        assert.ok(Array.isArray(foundCall.matches));
        const byCall = foundCall.matches.find((item: { reference?: string }) => item.reference === reference);
        assert.ok(byCall, "find by original callID must locate the L1 reference");
        assert.equal(byCall.offset, 0);

        const foundQuery = JSON.parse(contentText(result(afterFindQuery, ingressFindQueryID)) ?? "null");
        assert.equal(foundQuery.status, "ok");
        assert.ok(Array.isArray(foundQuery.matches));
        const expectedOffset = [...ingressOriginal.slice(0, ingressOriginal.indexOf(ingressQuery))].length;
        const byQuery = foundQuery.matches.find((item: { reference?: string }) => item.reference === reference);
        assert.ok(byQuery, "find by literal query must locate the L1 reference");
        assert.equal(byQuery.offset, expectedOffset);
        assert.equal(byQuery.matchLength, [...ingressQuery].length);

        const recalled = JSON.parse(contentText(result(afterRecall, ingressRecallID)) ?? "null");
        assert.equal(recalled.status, "ok");
        assert.equal(recalled.reference, reference);
        assert.equal(recalled.offset, 0);
        assert.equal(recalled.text, ingressOriginal);
        assert.equal(recalled.nextOffset, null);

        const status = JSON.parse(contentText(result(afterStatus, ingressStatusID)) ?? "null");
        assert.ok(status && typeof status === "object");
        assert.ok(status.totals && typeof status.totals === "object" && !Array.isArray(status.totals));
        assert.ok(status.archive && typeof status.archive === "object" && !Array.isArray(status.archive));
        assert.equal(status.totals.ingressCount, 1);
        assert.ok(status.totals.ingressEstimatedSavedTokens > 0);
        assert.ok(status.totals.totalEstimatedSavedTokens >= status.totals.ingressEstimatedSavedTokens);
        assert.ok(status.totals.recallSuccess >= 1);
        assert.ok(status.totals.searchSuccess >= 2);
        assert.equal(status.archive.unavailable, undefined);
        assert.ok(status.archive.records >= 1 && status.archive.active >= 1 && status.archive.bytes > 0);
        assert.equal(JSON.stringify(status).includes(ingressQuery), false, "status must not expose text content");

        await host.close();
        host = undefined;
        const metrics = (await readFile(join(root, "metrics.jsonl"), "utf8")).trim().split("\n")
          .map((line) => JSON.parse(line) as Record<string, unknown>).filter((row) => row.sessionID === session.id);
        const ingressRows = metrics.filter((row) => row.event === "ingress");
        assert.equal(ingressRows.length, 1);
        assert.equal(ingressRows[0]?.estimatedSavedTokens,
          estimateTokens(ingressOriginal) - estimateTokens(visible));
        assert.equal(JSON.stringify(metrics).includes(ingressQuery), false, "metrics must not log original text");
      } finally {
        await host?.close();
      }
    });

    await t.test("default threshold large read", { timeout: 80_000 }, async (t) => {
      const root = await mkdtemp(join(tmpdir(), "lc-ingress-host-default-"));
      t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
      const directory = join(root, "workspace");
      const signal = AbortSignal.any([t.signal, AbortSignal.timeout(75_000)]);
      let host: Awaited<ReturnType<typeof startOpenCode>> | undefined;
      try {
        const fileContent = ingressLargeLines.join("\n");
        const fileBytes = Buffer.byteLength(fileContent, "utf8");
        const originalBytes = Buffer.byteLength(ingressLargeOriginal, "utf8");
        assert.ok(fileBytes >= 33 * 1024 && fileBytes <= 45 * 1024,
          `large fixture file must stay within 33-45 KiB: ${fileBytes}`);
        assert.ok(originalBytes >= 33 * 1024 && originalBytes <= 45 * 1024,
          `large read output must stay within 33-45 KiB: ${originalBytes}`);
        assert.ok(estimateTokens(ingressLargeOriginal) >= 8_000,
          `large read must cross the default ingress threshold: ${estimateTokens(ingressLargeOriginal)}`);
        // 只启用 ingress，使用真实默认 ingressMinimumTokens=8000 验证宿主行为。
        await writePluginFixture(root, directory, provider.baseURL, false, 0, { ingress: true });
        await writeFile(join(directory, "ingress-large-fixture.ts"), fileContent);
        host = await startOpenCode({ directory, profile: join(root, "profile"), signal, offline: true });
        await waitForModel(host.client, signal);
        const session = await host.client.session.create({
          title: "L1 ingress default threshold", model: { providerID: "local", id: "fixture" },
        }, { signal });
        assert.equal((await prompt(host.client, session.id, ingressDefaultStage, signal)).outcome, "succeeded");
        assert.deepEqual(provider.errors, []);
        const requests = provider.requests.get(ingressDefaultStage);
        assert.ok(requests);
        assert.equal(requests.length, 3, "read, recall by reference and final answer");
        const [beforeTool, firstVisible, afterRecall] = requests;
        assert.ok(beforeTool && firstVisible && afterRecall);
        assert.equal(result(beforeTool, ingressDefaultReadID), undefined);

        const visible = contentText(result(firstVisible, ingressDefaultReadID));
        assert.ok(visible, "the first model-visible request after large read must contain its result");
        const marker = visible.match(archiveMarker);
        assert.ok(marker?.[1], "large read should carry an ingress checkpoint under the default threshold");
        const reference = marker[1];
        assert.ok(visible.length < ingressLargeOriginal.length);
        assert.ok(estimateTokens(visible) < estimateTokens(ingressLargeOriginal));
        assert.equal(visible.includes(ingressLargeQuery), false,
          "the middle target marker must be omitted from the first visible view");
        assert.match(visible, /^Read file ingress-large-fixture\.ts, lines 1-400\n/);
        assert.ok(visible.includes("from this inbound tool result"));
        assert.equal(visible.includes("historical"), false);
        assert.equal(contentText(result(afterRecall, ingressDefaultReadID)), visible);

        const recalled = JSON.parse(contentText(result(afterRecall, ingressDefaultRecallID)) ?? "null");
        assert.equal(recalled.status, "ok");
        assert.equal(recalled.reference, reference);
        assert.equal(recalled.query, ingressLargeQuery);
        const expectedOffset = [...ingressLargeOriginal.slice(0, ingressLargeOriginal.indexOf(ingressLargeQuery))].length;
        assert.equal(recalled.matchOffset, expectedOffset);
        assert.equal(recalled.matchLength, [...ingressLargeQuery].length);
        assert.equal(recalled.offset, expectedOffset);
        assert.equal(recalled.text, [...ingressLargeOriginal].slice(expectedOffset, expectedOffset + 128).join(""));
        assert.ok(recalled.text.startsWith(ingressLargeQuery));
        assert.equal(recalled.nextOffset, expectedOffset + 128);
        assert.equal(recalled.nextQueryOffset, expectedOffset + [...ingressLargeQuery].length);

        await host.close();
        host = undefined;
        const metrics = (await readFile(join(root, "metrics.jsonl"), "utf8")).trim().split("\n")
          .map((line) => JSON.parse(line) as Record<string, unknown>).filter((row) => row.sessionID === session.id);
        const ingressRows = metrics.filter((row) => row.event === "ingress");
        assert.equal(ingressRows.length, 1);
        assert.equal(ingressRows[0]?.estimatedSavedTokens,
          estimateTokens(ingressLargeOriginal) - estimateTokens(visible));
        assert.equal(JSON.stringify(metrics).includes(ingressLargeQuery), false,
          "metrics must not log original text");
      } finally {
        await host?.close();
      }
    });

    await t.test("backup failure keeps original", { timeout: 80_000 }, async (t) => {
      const root = await mkdtemp(join(tmpdir(), "lc-ingress-host-failure-"));
      t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
      const directory = join(root, "workspace");
      const signal = AbortSignal.any([t.signal, AbortSignal.timeout(75_000)]);
      let host: Awaited<ReturnType<typeof startOpenCode>> | undefined;
      try {
        await writePluginFixture(root, directory, provider.baseURL, false, 0,
          { ingress: true, ingressMinimumTokens: 200 });
        await writeFile(join(directory, "ingress-fixture.txt"), ingressLines.join("\n"));
        await writeFile(join(root, "archive"), "This file prevents archive directory creation.");
        host = await startOpenCode({ directory, profile: join(root, "profile"), signal, offline: true });
        await waitForModel(host.client, signal);
        const session = await host.client.session.create({
          title: "L1 ingress failure", model: { providerID: "local", id: "fixture" },
        }, { signal });
        assert.equal((await prompt(host.client, session.id, ingressFailureStage, signal)).outcome, "succeeded");
        assert.deepEqual(provider.errors, []);
        const requests = provider.requests.get(ingressFailureStage);
        assert.ok(requests);
        assert.equal(requests.length, 2);
        const afterRead = requests[1]!;
        const visible = contentText(result(afterRead, ingressFailureReadID));
        assert.equal(visible, ingressOriginal, "failed backup must keep the full original result");
        assert.equal(visible?.includes("[Live Compact omitted"), false);
        assert.ok(visible?.includes(ingressQuery));
        await host.close();
        host = undefined;
        const metrics = (await readFile(join(root, "metrics.jsonl"), "utf8")).trim().split("\n")
          .map((line) => JSON.parse(line) as Record<string, unknown>).filter((row) => row.sessionID === session.id);
        assert.ok(metrics.some((row) => row.event === "fallback" && row.operation === "ingress"));
        assert.equal(metrics.some((row) => row.event === "ingress"), false);
        assert.equal(JSON.stringify(metrics).includes(ingressQuery), false);
      } finally {
        await host?.close();
      }
    });
  } finally {
    await provider.close();
  }
});

test("宿主含图片窗口中仅压缩最后媒体之后的文本并保留后续请求媒体", { timeout: 90_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "lc-media-host-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const provider = await scriptedProvider(false);
  const directory = join(root, "workspace");
  const signal = AbortSignal.any([t.signal, AbortSignal.timeout(85_000)]);
  let host: Awaited<ReturnType<typeof startOpenCode>> | undefined;
  try {
    // 默认 protectedToolRounds / minimumContextTokens：媒体前回合总请求不足门槛，
    // 媒体后回合跨过门槛且最早两条读结果不在默认保护的最后三轮内。
    await writePluginFixture(root, directory, provider.baseURL, false, 7, {},
      { input: 0, output: 0, cache: { read: 0, write: 0 } }, ["text", "image"]);
    await writeFile(join(directory, "pixel.png"), Buffer.from(mediaPixelPNGBase64, "base64"));
    host = await startOpenCode({ directory, profile: join(root, "profile"), signal, offline: true });
    const { client } = host;
    await waitForModel(client, signal);
    const session = await client.session.create({ title: "Media window", model: { providerID: "local", id: "fixture" } }, { signal });
    const sessionID = session.id;
    const run = async (stage: number) => {
      const finished = await prompt(client, sessionID, stage, signal);
      assert.deepEqual(provider.errors, []);
      assert.equal(finished.outcome, "succeeded", `stage ${stage}`);
      const requests = provider.requests.get(stage);
      assert.ok(requests?.length, `stage ${stage} made no requests`);
      return requests;
    };

    const beforeRequests = await run(mediaBeforeStage);
    assert.equal(beforeRequests.length, 3, "two reads and the final answer");
    const beforeOrigin = beforeRequests.at(-1)!;
    const beforeText = [1, 2].map(index => contentText(result(beforeOrigin, readID(mediaBeforeStage, index))));
    for (const text of beforeText) {
      assert.ok(text);
      assert.doesNotMatch(text, archiveMarker);
    }

    const imageRequests = await run(mediaImageStage);
    assert.equal(imageRequests.length, 2, "pixel read and the final answer");
    const imageOrigin = imageRequests.at(-1)!;
    const presentedImages = imageDataUrls(imageOrigin);
    assert.ok(presentedImages.length >= 1, "host should present the read image to an image-capable model");
    assertNoMediaRemovalHint(imageOrigin);

    const afterRequests = await run(mediaAfterStage);
    assert.equal(afterRequests.length, 6, "five reads and the final answer");
    const afterOrigin = afterRequests.at(-1)!;
    // 以首次宿主规范化后的真实请求为基准，不硬编码输入 PNG 的 base64（两门禁版本可能重编码）。
    const baselineImages = imageDataUrls(afterOrigin);
    assert.ok(baselineImages.length >= 1, "the persisted pre-compaction request should still carry the image");
    const baselineImage = baselineImages[0]!;
    assert.ok(presentedImages.includes(baselineImage), "the same host-normalized image should be presented across turns");
    assertNoMediaRemovalHint(afterOrigin);
    for (const request of beforeRequests) {
      for (let index = 1; index <= 2; index++) {
        const text = contentText(result(request, readID(mediaBeforeStage, index)));
        if (text) assert.doesNotMatch(text, archiveMarker, "媒体前 originating 回合必须看到完整原文");
      }
    }
    for (const request of afterRequests) {
      for (let index = 1; index <= 5; index++) {
        const text = contentText(result(request, readID(mediaAfterStage, index)));
        if (text) assert.doesNotMatch(text, archiveMarker, "媒体后 originating 回合必须看到完整原文");
      }
    }

    let nativeMessages: SessionContext["messages"] | undefined;
    for (;;) {
      const history = await client.session.context({ sessionID }, { signal });
      const durable = history.find(entry => entry.type === "compaction" && entry.status === "completed" &&
        entry.metadata?.liveCompact === "replacement-v1" && Array.isArray(entry.native?.messages));
      if (durable?.type === "compaction" && durable.status === "completed" &&
        durable.metadata?.liveCompact === "replacement-v1" && Array.isArray(durable.native?.messages)) {
        nativeMessages = durable.native.messages as unknown as SessionContext["messages"];
        break;
      }
      await delay(200, undefined, { signal });
    }
    assert.ok(nativeMessages);
    assert.equal(provider.compactionRequests.length, 0, "local maintenance must not request a model summary");
    // native.messages 中的媒体语义应与首次宿主规范化后的图片一致（不比较两版 read 伴随文本）。
    assert.ok(nativeMediaKeys(nativeMessages).includes(baselineImage),
      "native.messages should preserve the host-normalized media payload");

    const followRequests = await run(mediaFollowStage);
    const next = followRequests[0]!;
    assert.ok(imageDataUrls(next).includes(baselineImage),
      "the next OpenAI-compatible request should still carry the same image data URL");
    assertNoMediaRemovalHint(next);
    for (const [index, text] of beforeText.entries()) {
      assert.equal(contentText(result(next, readID(mediaBeforeStage, index + 1))), text,
        "text before the last media must remain uncompressed");
    }
    for (const index of [1, 2]) {
      const id = readID(mediaAfterStage, index);
      const before = contentText(result(afterOrigin, id));
      const after = contentText(result(next, id));
      assert.ok(before && after);
      assert.match(after, archiveMarker, "the earliest text after the last media should be compressed");
      assert.ok(after.length < before.length);
    }
    for (const index of [3, 4, 5]) {
      assert.deepEqual(result(next, readID(mediaAfterStage, index)), result(afterOrigin, readID(mediaAfterStage, index)),
        "protected recent results remain unchanged");
    }

    const metrics = (await readFile(join(root, "metrics.jsonl"), "utf8")).trim().split("\n")
      .map(line => JSON.parse(line)).filter(row => row.sessionID === sessionID);
    assert.ok(!metrics.some(row => row.event === "planning" && row.reason === "protected-instructions-or-media"),
      "media must not veto the whole session");
    const admitted = metrics.find(row => row.event === "planning" && row.reason === "admitted");
    assert.ok(admitted, "media-after text should be admitted under default thresholds");
    assert.equal(admitted.strategy, "individual");
    assert.ok((admitted.counts?.beforeMedia ?? 0) >= 1, "pre-media candidates should be excluded by the media boundary");
    const replacement = metrics.find(row => row.event === "replacement");
    assert.ok(replacement?.count >= 1 && replacement.estimatedSavedTokens > 0);
    assert.equal(provider.compactionRequests.length, 0);
    assert.deepEqual(provider.errors, []);
  } finally {
    await host?.close();
    await provider.close();
  }
});
