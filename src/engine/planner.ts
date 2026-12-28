import type { Candidate, EligibleResult } from "./eligibility.ts";
import { reduce } from "./reducer.ts";
import type { Cut, TokenEstimate } from "./reducer.ts";

export type { Candidate } from "./eligibility.ts";
export type { Cut } from "./reducer.ts";

/** Counts describe candidate alternatives examined in one maintenance cycle, not unique history. */
export interface PlanningDiagnostics {
  sizeValidCandidates: number;
  evaluatedBatches: number;
}

export const createPlanningDiagnostics = (): PlanningDiagnostics => ({ sizeValidCandidates: 0, evaluatedBatches: 0 });

export interface PlannerOptions {
  readonly minimumSourceTokens: number;
  readonly maxCutsPerCycle: number;
  readonly estimateTokens: TokenEstimate;
  readonly diagnostics?: PlanningDiagnostics;
  /** Parsed from this cycle's unchanged snapshot; never retained across awaits or turns. */
  readonly eligibleResults?: ReadonlyMap<Candidate, EligibleResult>;
  /** 重建后缀 tokens 与净省 tokens 的可选上限；未设置或非法值表示不限制。 */
  readonly maxCacheRebuildRatio?: number;
  /** 按原始消息下标索引的规范化后缀估算（与 individual 候选 suffixTokens 同源）；span 规划复用同一数组，未提供时 span 在规范化视图上现算。长度须为原始消息数 + 1。 */
  readonly normalizedSuffixSizes?: readonly number[];
}

export function recordPlanEvaluation(options: PlannerOptions): void {
  if (options.diagnostics) options.diagnostics.evaluatedBatches++;
}

/** 预算只约束完整方案，不在候选阶段剪枝，从而保留可由组合满足预算的次优方案。 */
export function withinCacheRebuildBudget(saved: number, suffix: number, ratio: number | undefined): boolean {
  if (ratio === undefined) return true;
  if (!Number.isFinite(ratio) || ratio < 0) return true;
  if (!Number.isFinite(saved) || saved <= 0 || !Number.isFinite(suffix) || suffix < 0) return false;
  return suffix <= ratio * saved;
}

export function scorePlan(saved: number, suffix: number): number {
  if (!Number.isFinite(saved) || saved <= 0 || !Number.isFinite(suffix) || suffix < 0) return -Infinity;
  return Math.max(Number.MIN_VALUE, saved / (1 + suffix / saved));
}

/** The controller supplies chronological, completed candidates after the last checkpoint. */
export function planCuts(candidates: readonly Candidate[], options: PlannerOptions): Cut[] {
  const limit = options.maxCutsPerCycle;
  if (!Number.isSafeInteger(limit) || limit < 1) return [];
  type Selection = { cut: Cut; next: Selection | undefined };
  const later: { head: Selection | undefined; saved: number }[] = [{ head: undefined, saved: 0 }];
  let best: Selection | undefined;
  let bestScore = 0;
  for (let index = candidates.length - 1; index >= 0; index--) {
    const candidate = candidates[index];
    if (!candidate) continue;
    const cut = reduce(candidate, options.estimateTokens, options.minimumSourceTokens, options.eligibleResults?.get(candidate));
    if (!cut) continue;
    if (options.diagnostics) options.diagnostics.sizeValidCandidates++;
    for (let size = Math.min(limit, later.length); size >= 1; size--) {
      const prior = later[size - 1];
      if (!prior) continue;
      const saved = prior.saved + cut.estimatedSavingsTokens;
      const selected: Selection = { cut, next: prior.head };
      const suffix = Math.max(0, cut.cacheSuffixTokens - prior.saved);
      const score = scorePlan(saved, suffix);
      recordPlanEvaluation(options);
      if (score > bestScore && withinCacheRebuildBudget(saved, suffix, options.maxCacheRebuildRatio)) {
        bestScore = score;
        best = selected;
      }
      // Keep the largest later savings even if this partial plan exceeds the
      // budget alone: an earlier cut can still make the combined plan feasible.
      if (!later[size] || saved > later[size]!.saved) later[size] = { head: selected, saved };
    }
  }
  const cuts: Cut[] = [];
  for (let selected = best; selected; selected = selected.next) cuts.push(selected.cut);
  let savingsAfter = 0;
  return cuts.toReversed().map(cut => {
    const selected = { ...cut, cacheSuffixTokens: Math.max(0, cut.cacheSuffixTokens - savingsAfter) };
    savingsAfter += cut.estimatedSavingsTokens;
    return selected;
  }).reverse();
}
