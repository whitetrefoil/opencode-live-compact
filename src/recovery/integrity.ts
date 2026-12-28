import { createHash } from "node:crypto";
import type { SessionContext } from "@opencode/plugin/promise/session";

export interface RecoveryIdentity {
  readonly sessionID: string;
  readonly messageID: string;
  readonly partID: string;
  readonly callID: string;
  readonly tool: string;
}

type HostMessage = SessionContext["messages"][number];
type HostPart = HostMessage["content"][number];

const referencePattern = /^lc1_[0-9a-f]{32}$/;

export function hashText(text: string): string {
  // Hash the JSON string so distinct lone surrogates survive the UTF-8 encoding.
  return createHash("sha256").update(JSON.stringify(text)).digest("hex");
}

// 严格对齐宿主 `op` 的归一规则：自有 `native` 存在时其值（即使为 undefined 或 null）
// 覆盖 `providerMetadata`；否则只取自有 `providerMetadata`。只看自有属性
// （Object.hasOwn），不看原型链继承值；归一为 undefined 时最终不写入 JSON。
function providerMetadataOf(value: Record<string, unknown>): unknown {
  if (Object.hasOwn(value, "native")) return value["native"];
  return Object.hasOwn(value, "providerMetadata") ? value["providerMetadata"] : undefined;
}

function setField(out: Record<string, unknown>, key: string, value: unknown): void {
  // 值为 undefined 的可选字段不写入（JSON.stringify 本也会丢弃），null 必须保留；
  // 按固定顺序逐个写入，保证跨 hook 视图的序列化结果逐字一致。
  if (value !== undefined) out[key] = value;
}

// omo-slim 排在本插件之前时，会向首个持久 user 消息追加一个带
// `metadata["oh-my-opencode-slim.phaseReminder"] === true` 标记的 text part，
// 而其 compaction bridge 会把该 part 剥离后再发压缩请求。两视图因此只差这一
// transient part。仅在规范化投影中过滤它（与无持久 id 的请求级 user 消息同等
// 对待），真实消息不删、替换输出不变；普通 text part、未标记的 synthetic part
// 或标记值不精确为 true 的 part 仍照常参与哈希并安全回退。
export function isPhaseReminderPart(part: HostPart): boolean {
  const raw = part as unknown as Record<string, unknown>;
  if (raw["type"] !== "text") return false;
  const metadata = raw["metadata"];
  if (metadata === null || typeof metadata !== "object") return false;
  return (metadata as Record<string, unknown>)["oh-my-opencode-slim.phaseReminder"] === true;
}

function canonicalPart(part: HostPart): Record<string, unknown> {
  const raw = part as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = { type: raw["type"] };
  const metadata = () => setField(out, "providerMetadata", providerMetadataOf(raw));
  switch (raw["type"]) {
    case "text":
      setField(out, "text", raw["text"]);
      break;
    case "reasoning":
      setField(out, "text", raw["text"]);
      setField(out, "encrypted", raw["encrypted"]);
      break;
    case "tool-call":
      setField(out, "id", raw["id"]);
      setField(out, "name", raw["name"]);
      setField(out, "namespace", raw["namespace"]);
      setField(out, "input", raw["input"]);
      setField(out, "providerExecuted", raw["providerExecuted"]);
      break;
    case "tool-result":
      setField(out, "id", raw["id"]);
      setField(out, "name", raw["name"]);
      setField(out, "namespace", raw["namespace"]);
      setField(out, "result", raw["result"]);
      setField(out, "providerExecuted", raw["providerExecuted"]);
      break;
    case "media": {
      // media 是全字段兜底的明确例外：不沿用已知 part 剔除 metadata 的口径，全部自有字段
      // （含 metadata）都参与哈希，仅剔除 cache 并按既有规则归一 native/providerMetadata；
      // 顶层 key 按稳定排序写入，避免仅字段插入顺序不同造成跨视图假失配。嵌套值内部顺序不重排。
      for (const key of Object.keys(raw).sort()) {
        if (key === "type" || key === "cache" || key === "native" || key === "providerMetadata") continue;
        setField(out, key, raw[key]);
      }
      break;
    }
    case "compaction":
      setField(out, "provider", raw["provider"]);
      setField(out, "id", raw["id"]);
      setField(out, "encrypted", raw["encrypted"]);
      // text 可为 null（provider 未能生成摘要），保留 null 而不是丢弃。
      setField(out, "text", raw["text"]);
      break;
    case "effort":
      setField(out, "effort", raw["effort"]);
      setField(out, "previous", raw["previous"]);
      break;
    default:
      // 未知 part 类型的安全兜底：保留全部自有可枚举字段（仅剔除 cache，
      // native 按宿主规则归一为 providerMetadata）。未来宿主新增的任何语义字段都不会
      // 被静默丢弃；两侧只要有差异哈希就不等并安全回退，不会误判为一致。
      for (const key of Object.keys(raw)) {
        if (key === "type" || key === "cache" || key === "native" || key === "providerMetadata") continue;
        setField(out, key, raw[key]);
      }
      break;
  }
  metadata();
  return out;
}

/**
 * 把一条消息投影为宿主语义字段组成的全新对象（固定 key 顺序）。
 * 只保留 `id`/`role`/`content`/`providerMetadata`（含 `native` 归一）；
 * 其他插件在 `context` 阶段附加的 `sessionID`/`agent` 以及已知 part 上的
 * `cache`/`metadata` 等非语义字段被剔除（未知 part 保留全部自有字段、仅剔除
 * `cache` 并归一 `native`，避免未来新增语义字段造成的假一致；media part 是
 * 明确例外：含 `metadata` 在内的全部自有顶层字段参与哈希、仅剔除 `cache` 并
 * 归一 `native`，顶层 key 稳定排序，见 `canonicalPart`）。投影结果仅用于
 * 哈希与归档原文，不能用来替换回传宿主的原始消息（回传仍须基于原始对象做局部替换）。
 */
export function canonicalHistoryMessage(message: HostMessage): HostMessage {
  const raw = message as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  setField(out, "id", raw["id"]);
  setField(out, "role", raw["role"]);
  const content = raw["content"];
  out["content"] = Array.isArray(content)
    ? content.filter(part => !isPhaseReminderPart(part as HostPart)).map(part => canonicalPart(part as HostPart))
    : [];
  setField(out, "providerMetadata", providerMetadataOf(raw));
  return out as unknown as HostMessage;
}

export function isRequestOnlyUser(message: HostMessage): boolean {
  // 与既有口径一致：无持久 id（包括空字符串）的 user 消息是请求级注入，不属于权威历史。
  return message.role === "user" && !message.id;
}

/** 过滤请求级注入消息并逐条投影，得到可跨 hook 视图比较的规范化持久视图。 */
export function canonicalHistoryMessages(messages: readonly HostMessage[]): HostMessage[] {
  return messages.filter(message => !isRequestOnlyUser(message)).map(canonicalHistoryMessage);
}

export interface CanonicalHistoryView {
  readonly canonical: HostMessage[];
  /** canonical 下标 -> 原始 messages 下标。 */
  readonly canonicalToRaw: number[];
  /** 原始 messages 下标 -> canonical 下标；被过滤的消息为 undefined。 */
  readonly rawToCanonical: (number | undefined)[];
}

export function canonicalHistoryView(messages: readonly HostMessage[]): CanonicalHistoryView {
  const canonical: HostMessage[] = [];
  const canonicalToRaw: number[] = [];
  const rawToCanonical: (number | undefined)[] = [];
  for (const [rawIndex, message] of messages.entries()) {
    if (isRequestOnlyUser(message)) {
      rawToCanonical.push(undefined);
      continue;
    }
    rawToCanonical.push(canonical.length);
    canonicalToRaw.push(rawIndex);
    canonical.push(canonicalHistoryMessage(message));
  }
  return { canonical, canonicalToRaw, rawToCanonical };
}

/**
 * 计算用于回放校验的前缀哈希。宿主在请求中注入的用户级临时消息（如记忆上下文）没有持久 id，
 * 也不存在于权威压缩历史中，因此只忽略它们；带 phase-reminder 精确标记的
 * transient text part 同样只在投影中忽略；其余消息按宿主语义字段投影，
 * 忽略其他插件在 `context` 阶段附加的 `sessionID`/`agent`/`cache` 等非语义字段，
 * 持久消息的 `id`、`role`、顺序、`content` 语义字段与 `providerMetadata` 仍严格参与哈希。
 */
export function canonicalPrefixHash(
  messages: readonly HostMessage[],
  end: number,
): string {
  return hashText(JSON.stringify(canonicalHistoryMessages(messages.slice(0, end))));
}

export function recoveryReference(identity: RecoveryIdentity, sourceHash: string): string {
  const key = JSON.stringify([
    identity.sessionID,
    identity.messageID,
    identity.partID,
    identity.callID,
    identity.tool,
    sourceHash,
  ]);
  return `lc1_${createHash("sha256").update(key).digest("hex").slice(0, 32)}`;
}

export function isRecoveryReference(value: string): boolean {
  return referencePattern.test(value);
}

export function recoveryReferences(text: string): Set<string> {
  return new Set(text.match(/\blc1_[0-9a-f]{32}\b/g));
}
