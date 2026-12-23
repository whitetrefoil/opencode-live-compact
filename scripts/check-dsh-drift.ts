import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

// 只读检查上游原版 DSH 的最新稳定版与默认分支漂移，不执行合并、推送或任何写操作。
export const DSH_BASELINE = {
  repository: "Tranquillitatis-Lab/dsh-live-compact",
  tag: "v1.2.1",
  commit: "fe2bd6676b541db822afed442366a5a32c9e7d0f",
} as const;

const apiBase = `https://api.github.com/repos/${DSH_BASELINE.repository}`;
const webBase = `https://github.com/${DSH_BASELINE.repository}`;

export type DshFetch = (input: string, init?: RequestInit) => Promise<Response>;

export type DshDriftResult = {
  readonly status: "current" | "update" | "network-error";
  readonly stableTag?: string;
  readonly stableCompareUrl?: string;
  readonly defaultBranchHead?: string;
  readonly defaultBranchCompareUrl?: string;
  readonly error?: string;
};

function field(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null || !(key in value)) return;
  return (value as Record<string, unknown>)[key];
}

async function requestJson(fetcher: DshFetch, url: string, headers: Record<string, string>, signal: AbortSignal): Promise<unknown> {
  const response = await fetcher(url, { headers, signal });
  if (!response.ok) throw new Error(`GitHub API ${response.status} ${response.statusText}`.trim());
  return response.json();
}

export async function checkDshDrift(options: {
  fetch?: DshFetch;
  token?: string;
  timeoutMs?: number;
} = {}): Promise<DshDriftResult> {
  const fetcher: DshFetch = options.fetch ?? ((input, init) => fetch(input, init));
  const headers: Record<string, string> = {
    accept: "application/vnd.github+json",
    "user-agent": "opencode-live-compact-dsh-drift-check",
    "x-github-api-version": "2022-11-28",
  };
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  const signal = AbortSignal.timeout(options.timeoutMs ?? 15_000);
  try {
    const [release, commits] = await Promise.all([
      requestJson(fetcher, `${apiBase}/releases/latest`, headers, signal),
      requestJson(fetcher, `${apiBase}/commits?per_page=1`, headers, signal),
    ]);
    const stableTag = field(release, "tag_name");
    const latestCommit = Array.isArray(commits) ? commits[0] : undefined;
    const defaultBranchHead = field(latestCommit, "sha");
    if (typeof stableTag !== "string" || stableTag.length === 0 ||
        typeof defaultBranchHead !== "string" || defaultBranchHead.length === 0) {
      throw new Error("GitHub API 响应缺少 tag_name 或默认分支提交 sha");
    }
    const stableCompareUrl = stableTag === DSH_BASELINE.tag ? undefined
      : `${webBase}/compare/${encodeURIComponent(DSH_BASELINE.tag)}...${encodeURIComponent(stableTag)}`;
    const defaultBranchCompareUrl = defaultBranchHead === DSH_BASELINE.commit ? undefined
      : `${webBase}/compare/${DSH_BASELINE.commit}...${encodeURIComponent(defaultBranchHead)}`;
    return {
      status: stableCompareUrl || defaultBranchCompareUrl ? "update" : "current",
      stableTag,
      ...(stableCompareUrl ? { stableCompareUrl } : {}),
      defaultBranchHead,
      ...(defaultBranchCompareUrl ? { defaultBranchCompareUrl } : {}),
    };
  } catch (error) {
    return { status: "network-error", error: error instanceof Error ? error.message : String(error) };
  }
}

export function formatDshDrift(result: DshDriftResult): string {
  const lines = [`DSH 基线：${DSH_BASELINE.repository} ${DSH_BASELINE.tag} @ ${DSH_BASELINE.commit}`];
  if (result.status === "network-error") {
    lines.push(`上游检查失败（网络/API 错误）：${result.error ?? "未知错误"}`, "结论：NETWORK_ERROR（未判定为上游更新）");
    return lines.join("\n");
  }
  const stableTag = result.stableTag ?? DSH_BASELINE.tag;
  const head = result.defaultBranchHead ?? DSH_BASELINE.commit;
  lines.push(`最新稳定版：${stableTag}（${stableTag === DSH_BASELINE.tag ? "与基线一致" : "发现更新"}）`);
  if (result.stableCompareUrl) lines.push(`稳定版对比：${result.stableCompareUrl}`);
  lines.push(`默认分支 HEAD：${head}（${head === DSH_BASELINE.commit ? "与基线一致" : "发现漂移"}）`);
  if (result.defaultBranchCompareUrl) lines.push(`默认分支对比：${result.defaultBranchCompareUrl}`);
  lines.push(`结论：${result.status === "update" ? "UPDATE（仅报告，不自动合并）" : "CURRENT"}`);
  return lines.join("\n");
}

export function dshDriftExitCode(result: DshDriftResult): number {
  return result.status === "current" ? 0 : result.status === "update" ? 1 : 2;
}

async function main() {
  const result = await checkDshDrift({
    token: process.env.GITHUB_TOKEN || process.env.GH_TOKEN,
    timeoutMs: 15_000,
  });
  process.stdout.write(`${formatDshDrift(result)}\n`);
  process.exitCode = dshDriftExitCode(result);
}

const invokedDirectly = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  });
}
