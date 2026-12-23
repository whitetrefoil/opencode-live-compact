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

export async function restore(
  store: Pick<RecoveryStore, "recall">,
  sessionID: string,
  reference: string,
  offset = 0,
  limit = maxRecallCodePoints,
  query?: string,
): Promise<RecallResult> {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1) {
    return { status: "invalid_range" };
  }
  if (query !== undefined && (typeof query !== "string" || !query || [...query].length > maxRecallQueryCodePoints)) {
    return { status: "invalid_query" };
  }

  const lookup = await store.recall(sessionID, reference).catch(() => ({ status: "unavailable", reason: "storage-unavailable" } as const));
  if (lookup.status === "unavailable") return { ...lookup, action: "Re-read the original source or rerun the relevant tool; do not infer omitted details." };
  const record = lookup.record;
  const page = readPage(record.original, offset, limit);
  if (!page) return { status: "invalid_range" };
  if (query === undefined) return { status: "ok", reference, ...page };

  const match = findLiteral(record.original, offset, query);
  if (!match) return { status: "no_match", reference, query, offset };
  const context = readPage(record.original, match.matchOffset, limit)!;
  return {
    status: "ok",
    reference,
    query,
    matchOffset: match.matchOffset,
    matchLength: match.matchLength,
    offset: context.offset,
    text: context.text,
    nextOffset: context.nextOffset,
    nextQueryOffset: match.matchOffset + match.matchLength,
  };
}
