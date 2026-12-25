import type { Context } from "@opencode/plugin/promise/plugin";
import type { SessionContext } from "@opencode/plugin/promise/session";
import type { RecoveryIdentity } from "../recovery/integrity.ts";
import { hasOmittedCheckpoint, isSpanCheckpoint } from "./checkpoint.ts";

type History = Awaited<ReturnType<Context["session"]["context"]>>;
type Assistant = Extract<History[number], { type: "assistant" }>;
type Tool = Extract<Assistant["content"][number], { type: "tool" }>;
type ToolMessage = Extract<SessionContext["messages"][number], { role: "tool" }>;

import { parseShellReport, reportCommand, type ShellReport } from "./shell-report.ts";

export interface Candidate {
  readonly identity: RecoveryIdentity;
  readonly tool: Tool;
  readonly suffixTokens?: number;
}

export interface EligibleResult {
  readonly sourceText: string;
  readonly header?: string;
  readonly trailer: readonly string[];
  readonly entries: readonly string[];
  readonly firstEntry: number;
  readonly unit: "lines" | "entries" | "paths";
  readonly observation?: string;
  readonly report?: ShellReport;
}

const readHeader = /^Read (file|directory) (.+), (lines|entries) (\d+)-(\d+)$/;
const protectedDirectories = /^(?:\.(?:agents?|claude|codex|cursor|git|github|opencode|rules|ssh)|instructions?)$/i;
const protectedNames = /^(?:agents?|claude|gemini|codex|readme|skill|instructions?|.+\.instructions|\.env|\.netrc|\.npmrc)(?:\..*)?$|\.(?:log|pem|key)$/i;

const hasProviderMetadata = (value: object) => "providerMetadata" in value && value.providerMetadata !== undefined;
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function canRewriteToolResult(message: ToolMessage, part: ToolMessage["content"][number]): boolean {
  if (hasProviderMetadata(message) || part.providerExecuted ||
      (isObject(part.result) && hasProviderMetadata(part.result))) return false;
  if (!hasProviderMetadata(part)) return true;
  const metadata = part.providerMetadata;
  if (!isObject(metadata) || Object.keys(metadata).length !== 1 || !isObject(metadata.openai)) return false;
  return Object.keys(metadata.openai).length === 1 &&
    typeof metadata.openai.itemId === "string" && metadata.openai.itemId.length > 0;
}

function protectedPath(path: string): boolean {
  const parts = path.split(/[\\/]/);
  return parts.some((part) => protectedDirectories.test(part)) || protectedNames.test(parts.at(-1) ?? "");
}

// OpenCode 2.2.6 用 "Exited with code N" 表示非零退出，2.6.7 改为
// "Exit code: N"。两种提示都必须整块严格匹配，且与 metadata.exit 一致。
const exitNoticePattern = /^(?:Exited with code ([1-9]\d*)|Exit code: ([1-9]\d*))$/;
function parseExitNotice(text: string): number | undefined {
  const match = exitNoticePattern.exec(text);
  if (!match) return;
  const exit = Number(match[1] ?? match[2]);
  return Number.isSafeInteger(exit) && exit > 0 ? exit : undefined;
}

function originalText({ identity, tool }: Candidate): string | undefined {
  if (tool.id !== identity.callID || tool.name !== identity.tool || tool.executed === true) return;
  if (tool.state.status !== "completed") return;
  if (tool.state.content.length !== 1) {
    const [output, notice] = tool.state.content;
    const exit = tool.state.metadata?.exit;
    if (tool.name !== "shell" || tool.state.content.length !== 2 || output?.type !== "text" || notice?.type !== "text" ||
        typeof output.text !== "string" || typeof notice.text !== "string" ||
        Object.keys(output).length !== 2 || Object.keys(notice).length !== 2 || typeof exit !== "number" ||
        !Number.isSafeInteger(exit) || exit <= 0 || parseExitNotice(notice.text) !== exit) return;
  }
  const item = tool.state.content[0];
  if (item?.type === "text") return item.text;
}

function eligibleRead(tool: Tool, sourceText: string): EligibleResult | undefined {
  if (tool.state.status !== "completed") return;
  const { path, offset } = tool.state.input;
  const truncated = tool.state.metadata?.truncated;
  if (typeof path !== "string" || protectedPath(path) || typeof truncated !== "boolean") return;
  if (path.includes("://") || /[\r\n]/.test(path)) return;

  const [header, ...entries] = sourceText.split("\n");
  const match = header?.match(readHeader);
  if (!match || match[2] !== path) return;
  const kind = match[1];
  const unit = match[3];
  if ((kind === "file" && unit !== "lines") || (kind === "directory" && unit !== "entries")) return;
  if (unit !== "lines" && unit !== "entries") return;

  const start = Number(match[4]);
  const end = Number(match[5]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) return;
  if (start !== (offset === undefined || offset === 0 ? 1 : offset)) return;
  const trailer: string[] = [];
  if (truncated) {
    const last = entries.pop();
    if (last !== `[Output truncated. Continue reading with offset: ${end + 1}]`) return;
    trailer.push(last);
  }
  if (entries.length !== end - start + 1) return;
  if (unit === "lines" && !entries.every((entry, index) => entry.startsWith(`${start + index}: `))) return;
  if (unit === "entries" && !entries.every((entry) => entry.length > 0)) return;
  return { sourceText, header, entries, trailer, firstEntry: start, unit };
}

function eligibleGlob(tool: Tool, sourceText: string): EligibleResult | undefined {
  if (tool.state.status !== "completed" || typeof tool.state.input.pattern !== "string") return;
  const count = tool.state.metadata?.count;
  const truncated = tool.state.metadata?.truncated;
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 1 || typeof truncated !== "boolean") return;
  const entries = sourceText.split("\n");
  const trailer = truncated ? entries.splice(-2) : [];
  if (truncated && (trailer[0] !== "" || trailer[1] !== `(Results are truncated: showing first ${count} results. Consider using a more specific path or pattern.)`)) return;
  if (entries.length !== count || !entries.every((entry) => /^(?:[/\\]|[A-Za-z]:[/\\])/.test(entry))) return;
  return { sourceText, entries, trailer, firstEntry: 1, unit: "paths" };
}

function eligibleGrep(tool: Tool, sourceText: string): EligibleResult | undefined {
  if (tool.state.status !== "completed" || typeof tool.state.input.pattern !== "string") return;
  const { matches, truncated } = tool.state.metadata ?? {};
  if (typeof matches !== "number" || !Number.isSafeInteger(matches) || matches < 1 || typeof truncated !== "boolean") return;
  const [header, ...entries] = sourceText.split("\n");
  if (header !== `Found ${matches} matches`) return;
  const trailer = truncated ? entries.splice(-2) : [];
  if (truncated && (trailer[0] !== "" ||
      trailer[1] !== `(Results are truncated: showing first ${matches} results. Consider using a more specific path or pattern.)`)) return;
  let observed = 0;
  let file = false;
  for (const entry of entries) {
    if (/^  Line \d+: /.test(entry) && file) observed++;
    else if (/^[^\s].+:$/.test(entry) && !protectedPath(entry.slice(0, -1))) file = true;
    else if (!entry && file) file = false;
    else return;
  }
  if (observed !== matches) return;
  return { sourceText, header, entries, trailer, firstEntry: 2, unit: "lines" };
}

function eligibleShell(tool: Tool, sourceText: string): EligibleResult | undefined {
  if (tool.state.status !== "completed" || typeof tool.state.input.command !== "string") return;
  const { exit, signal, timeout, status, shellID, truncated } = tool.state.metadata ?? {};
  if (typeof exit !== "number" || !Number.isSafeInteger(exit) || signal !== undefined || timeout === true || shellID !== undefined ||
      (status !== undefined && status !== "completed") || truncated !== false) return;
  const entries = sourceText.split("\n");
  const command = reportCommand(tool.state.input.command);
  if (command) {
    const report = parseShellReport(command, sourceText, exit);
    return report && { sourceText, entries, trailer: [], firstEntry: 1, unit: "lines", report };
  }
  // A wrapper, pipe or alternate reporter can mask a failed command. Do not
  // reinterpret an unrecognized test/compiler run as generic successful output.
  if (exit !== 0 || /^TAP version \d+/m.test(sourceText) ||
      /(?:^|[\s;&|"'\\/])(?:node(?:\.exe)?\s+--test\b|tsc(?:\.cmd)?\b)/i.test(tool.state.input.command)) return;
  // A compound command can exit successfully after a failed subcommand.
  if (entries.some(line => /\b(?:error|failed|failure|traceback|exception|fatal|warning|warn|stderr)\b/i.test(line))) return;
  return { sourceText, entries, trailer: [], firstEntry: 1, unit: "lines", observation: "The host recorded exit code 0." };
}

// 保护旧回复中的高信号语句：已定、否决、待确认、约束、阻塞、下一步、失败/错误、明确决策与待办等。
// 中文只匹配明确的结论或待办语义，普通叙述中的“选择”“决定”“确认”不算高信号，避免误拒整段回复。
const proseHighSignal = new RegExp([
  String.raw`\b(?:must|required|constraint|decision|decided|unresolved|blocker|failed|error)\b`,
  String.raw`已定(?!义|位|期|价|时|制|量|额|向|理)|已决定|已确认|已确定|已敲定|定案|拍板|决定(?:采用|选用|改用|放弃)|最终选择(?:了)?\s*(?:方案|选项|[A-Za-z0-9])|改用(?:方案|选项|[A-Za-z0-9])`,
  String.raw`否决`,
  String.raw`(?<!期)待确认|待定|待决|未定(?!义|位|期|价|时|制|量|额|向|理)|未决|未解决|未确认|未确定|悬而未决`,
  String.raw`(?:等待|等)[^。；，,\n]{0,16}确认(?:后|再|之后|完成)?|待[^。；，,\n]{1,16}确认`,
  String.raw`(?:暂时|暂|先)?不要(?:修改|改动|更改|改|删除|删|提交|推送|覆盖|执行|处理)|暂(?:时)?不(?:修改|改动|更改|改|删除|删|提交|推送|覆盖|执行|处理)`,
  String.raw`后续(?:需要|需|待|要|还需|还待)(?:处理|跟进|修复|完成|解决)|待处理(?:的)?(?:问题|事项|任务)`,
  String.raw`约束|限制条件|前提条件|硬性要求|要求|必须|务必|不得|禁止|不允许`,
  String.raw`(?<![非无])阻塞`,
  String.raw`下一步`,
  String.raw`失败|错误|报错|异常|出错|未通过|不通过`,
].join("|"), "i");

function eligibleProse(sourceText: string): EligibleResult | undefined {
  const entries = sourceText.split("\n");
  if (entries.length < 3 || proseHighSignal.test(sourceText)) return;
  return { sourceText, entries, trailer: [], firstEntry: 1, unit: "lines",
    observation: "These are excerpts of a previous assistant response." };
}

export function eligibleResult(candidate: Candidate): EligibleResult | undefined {
  const sourceText = originalText(candidate);
  if (!sourceText || hasOmittedCheckpoint(sourceText) || isSpanCheckpoint(sourceText)) return;
  switch (candidate.tool.name) {
    case "read": return eligibleRead(candidate.tool, sourceText);
    case "glob": return eligibleGlob(candidate.tool, sourceText);
    case "grep": return eligibleGrep(candidate.tool, sourceText);
    case "shell": return eligibleShell(candidate.tool, sourceText);
    case "assistant_text": return eligibleProse(sourceText);
  }
}

type WireToolResult = ToolMessage["content"][number];
type WireMessage = SessionContext["messages"][number];

/** 含媒体 part 或工具文件结果的消息；这类消息本身永不作为替换目标。 */
export function messageContainsMedia(message: WireMessage): boolean {
  return message.content.some((part) => part.type === "media" ||
    (part.type === "tool-result" && part.result.type === "content" &&
      part.result.value.some((item) => item.type === "file")));
}

/** 最后一个含媒体消息的下标（不存在时为 -1）；其下标及之前的目标一律不参与压缩。 */
export function lastMediaMessageIndex(messages: readonly WireMessage[]): number {
  let last = -1;
  for (let index = 0; index < messages.length; index++) {
    if (messageContainsMedia(messages[index]!)) last = index;
  }
  return last;
}

/** The stock host renders nonzero shell output as [original stdout, exit notice]. */
export function visibleToolText(part: WireToolResult): { text: string; exit?: number } | undefined {
  const result = part.result;
  if (result.type === "text" && typeof result.value === "string") return { text: result.value };
  if (part.name !== "shell" || result.type !== "content" || result.value.length !== 2) return;
  const [output, notice] = result.value;
  if (output?.type !== "text" || notice?.type !== "text" || typeof output.text !== "string" || typeof notice.text !== "string" ||
      Object.keys(output).length !== 2 || Object.keys(notice).length !== 2) return;
  const exit = parseExitNotice(notice.text);
  if (exit === undefined) return;
  return { text: output.text, exit };
}

export function replaceToolText(part: WireToolResult, text: string): WireToolResult {
  const result = part.result;
  if (result.type === "content") {
    return { ...part, result: { ...result, value: result.value.map((item, i) =>
      i === 0 && item.type === "text" ? { ...item, text } : item) } };
  }
  return { ...part, result: { ...result, type: "text", value: text } };
}

export function matchingExitNotice(candidate: Candidate, visibleExit: number | undefined) {
  const state = candidate.tool.state;
  if (state.status !== "completed") return false;
  return state.content.length === 2 ? visibleExit !== undefined && visibleExit === state.metadata?.exit : visibleExit === undefined;
}
