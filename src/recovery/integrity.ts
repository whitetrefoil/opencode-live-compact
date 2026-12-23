import { createHash } from "node:crypto";

export interface RecoveryIdentity {
  readonly sessionID: string;
  readonly messageID: string;
  readonly partID: string;
  readonly callID: string;
  readonly tool: string;
}

const referencePattern = /^lc1_[0-9a-f]{32}$/;

export function hashText(text: string): string {
  // Hash the JSON string so distinct lone surrogates survive the UTF-8 encoding.
  return createHash("sha256").update(JSON.stringify(text)).digest("hex");
}

/**
 * 计算用于回放校验的前缀哈希。宿主在请求中注入的用户级临时消息（如记忆上下文）没有持久 id，
 * 也不存在于权威压缩历史中，因此只忽略它们；其他消息及其顺序原样参与哈希。
 */
export function canonicalPrefixHash(
  messages: readonly { readonly role: string; readonly id?: string | undefined }[],
  end: number,
): string {
  const persisted = messages.slice(0, end).filter(message => message.role !== "user" || Boolean(message.id));
  return hashText(JSON.stringify(persisted));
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
