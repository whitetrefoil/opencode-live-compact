import { codePointLength } from "../metrics/archive-key.ts";
import type { RecallLookup, RecoveryStore } from "./store.ts";

export const maxRecallCodePoints = 2_048;
export const maxRecallQueryCodePoints = 256;

export type RecallResult =
  | { readonly status: "ok"; readonly reference: string; readonly offset: number; readonly text: string; readonly nextOffset: number | null }
  | { readonly status: "ok"; readonly reference: string; readonly query: string; readonly matchOffset: number; readonly matchLength: number;
      readonly offset: number; readonly text: string; readonly nextOffset: number | null; readonly nextQueryOffset: number }
  | { readonly status: "no_match"; readonly reference: string; readonly query: string; readonly offset: number }
  | { readonly status: "invalid_query" }
  | { readonly status: "invalid_range" }
  | { readonly status: "unavailable"; readonly reason: Extract<RecallLookup, { status: "unavailable" }>["reason"]; readonly action: "Re-read the original source or rerun the relevant tool; do not infer omitted details." };

function readPage(original: string, offset: number, limit: number) {
  let codePoints = 0;
  let start = 0;
  let end = 0;
  const pageLength = Math.min(limit, maxRecallCodePoints);
  for (const point of original) {
    if (codePoints === offset) start = end;
    if (codePoints - offset === pageLength) {
      return { offset, text: original.slice(start, end), nextOffset: codePoints };
    }
    codePoints++;
    end += point.length;
  }
  if (offset > codePoints) return undefined;
  return { offset, text: offset === codePoints ? "" : original.slice(start), nextOffset: null };
}

function isCodePointBoundary(text: string, index: number) {
  if (index <= 0 || index >= text.length) return true;
  const before = text.charCodeAt(index - 1);
  const after = text.charCodeAt(index);
  return !(before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff);
}

export function findLiteral(original: string, offset: number, query: string) {
  let startUnit = 0;
  let codePoints = 0;
  while (startUnit < original.length && codePoints < offset) {
    const point = original.codePointAt(startUnit)!;
    startUnit += point > 0xffff ? 2 : 1;
    codePoints++;
  }
  if (codePoints < offset) return undefined;
  let searchUnit = startUnit;
  while (searchUnit <= original.length) {
    const unit = original.indexOf(query, searchUnit);
    if (unit === -1) return undefined;
    if (isCodePointBoundary(original, unit) && isCodePointBoundary(original, unit + query.length)) {
      let matchOffset = 0;
      for (let index = 0; index < unit;) {
        const point = original.codePointAt(index)!;
        index += point > 0xffff ? 2 : 1;
        matchOffset++;
      }
      let matchLength = 0;
      for (let index = unit; index < unit + query.length;) {
        const point = original.codePointAt(index)!;
        index += point > 0xffff ? 2 : 1;
        matchLength++;
      }
      return { matchOffset, matchLength };
    }
    searchUnit = unit + 1;
  }
  return undefined;
}

/**
 * 仅供进程内指标使用的回读诊断，不进入工具公开输出：成功时给出实际返回页起点、是否还有下一页
 * 以及查询模式，失败（含 no_match）只给 queryMode。调用方确有指标行输出时才应开启计数
 * （collectCounts，缺省开启仅供直接调用诊断）：总长需整段扫描原文，diagnostics 关闭时不应白付此开销；
 * 返回码点数由已知的 nextOffset 与总长推导，不再单独扫描页文本。
 */
export interface RecallDiagnostics {
  readonly queryMode: boolean;
  readonly offset?: number;
  readonly returnedChars?: number;
  readonly totalChars?: number;
  readonly hasMore?: boolean;
}

export async function restoreWithDiagnostics(
  store: Pick<RecoveryStore, "recall">,
  sessionID: string,
  reference: string,
  offset = 0,
  limit = maxRecallCodePoints,
  query?: string,
  options?: { readonly collectCounts?: boolean },
): Promise<{ result: RecallResult; diagnostics: RecallDiagnostics }> {
  const queryMode = query !== undefined;
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1) {
    return { result: { status: "invalid_range" }, diagnostics: { queryMode } };
  }
  if (query !== undefined && (typeof query !== "string" || !query || [...query].length > maxRecallQueryCodePoints)) {
    return { result: { status: "invalid_query" }, diagnostics: { queryMode } };
  }

  const lookup = await store.recall(sessionID, reference).catch(() => ({ status: "unavailable", reason: "storage-unavailable" } as const));
  if (lookup.status === "unavailable") {
    return { result: { ...lookup, action: "Re-read the original source or rerun the relevant tool; do not infer omitted details." }, diagnostics: { queryMode } };
  }
  const record = lookup.record;

  // 与旧版一致：先按请求 offset 校验范围（超出原文为 invalid_range，恰在末尾合法）。
  // 查询模式下该页文本不使用，但范围判定必须先于字面搜索，否则超界搜索无结果会误报 no_match。
  const requestedPage = readPage(record.original, offset, limit);
  if (!requestedPage) return { result: { status: "invalid_range" }, diagnostics: { queryMode } };

  // 普通分页与查询模式只在“取哪一页”上不同；成功页统一汇入同一处结果/诊断拼装，避免两套逻辑漂移。
  let result: RecallResult;
  let page: NonNullable<ReturnType<typeof readPage>>;
  if (query === undefined) {
    page = requestedPage;
    result = { status: "ok", reference, ...page };
  } else {
    const match = findLiteral(record.original, offset, query);
    if (!match) return { result: { status: "no_match", reference, query, offset }, diagnostics: { queryMode } };
    page = readPage(record.original, match.matchOffset, limit)!;
    result = {
      status: "ok",
      reference,
      query,
      matchOffset: match.matchOffset,
      matchLength: match.matchLength,
      offset: page.offset,
      text: page.text,
      nextOffset: page.nextOffset,
      nextQueryOffset: match.matchOffset + match.matchLength,
    };
  }

  const totalChars = options?.collectCounts === false ? undefined : codePointLength(record.original);
  return {
    result,
    diagnostics: {
      queryMode,
      offset: page.offset,
      ...(totalChars !== undefined
        ? { returnedChars: (page.nextOffset ?? totalChars) - page.offset, totalChars }
        : {}),
      hasMore: page.nextOffset !== null,
    },
  };
}

export async function restore(
  store: Pick<RecoveryStore, "recall">,
  sessionID: string,
  reference: string,
  offset = 0,
  limit = maxRecallCodePoints,
  query?: string,
): Promise<RecallResult> {
  // 公开包装层丢弃诊断，必须显式关闭计数，避免为无人读取的总长白付整段扫描。
  return (await restoreWithDiagnostics(store, sessionID, reference, offset, limit, query, { collectCounts: false })).result;
}
