# OpenCode Live Compact

**Keep context under control while the agent works.**

**English** · [简体中文](README.zh-CN.md)

[![OpenCode 2.2.6](https://img.shields.io/badge/OpenCode-2.2.6-111827)](https://github.com/anomalyco/opencode/releases/tag/v2.2.6)
[![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)](package.json)
[![Node.js 22.18+](https://img.shields.io/badge/Node.js-%E2%89%A522.18-417E38?logo=nodedotjs&logoColor=white)](package.json)
[![MIT license](https://img.shields.io/badge/License-MIT-22C55E)](LICENSE)
[![npm](https://img.shields.io/npm/v/opencode-live-compact?color=8cdb9f)](https://www.npmjs.com/package/opencode-live-compact)

[Results](#benchmark-results) · [Quick start](#quick-start) · [How it works](#how-it-works) · [Configuration](docs/architecture.md#configuration) · [Run benchmarks](benchmarks/README.md)

Long coding sessions accumulate file reads, command output, and intermediate explanations. **Live Compact** is a native OpenCode plugin that checks after successful turns and shortens eligible completed history locally. It makes no extra model calls for these reductions, preserves the prefix before each cut, and saves the original text for exact recall.

**The problem: waiting until the context window is nearly full lets unnecessary history pile up, then interrupts work with a large compaction.** Live Compact aims to keep that growth under control throughout the conversation, making small, safe reductions after completed turns. Don't wait until the window is full to start compacting.

## Terminal context and recall

![OpenCode terminal showing context usage before and after a cut, followed by a recall in progress and its result.](https://raw.githubusercontent.com/Haoming9527/opencode-live-compact/v0.2.0/docs/assets/terminal-demo.gif)

The bar above the prompt shows how much of the selected model’s context is in use. After a cut, `~` marks an estimate until OpenCode reports fresh usage. When the model calls `live_compact_recall`, the indicator shows the lookup and how many characters came back, or why it failed.

Diagnostic cards keep Node TAP test counts and complete failure blocks. For plain TypeScript compiler output, they keep each reported error code, exact text, and file location when present. If a failure cannot be accounted for or its details won’t fit, Live Compact keeps the full result.

## How it works

```mermaid
flowchart LR
    A[Successful turn ends] --> B[Check context and eligible history]
    B --> C[Save exact originals locally]
    C --> D[Shorten selected text]
    D --> E[OpenCode saves the smaller window]
    E --> A
    C -. Backup fails .-> F[Keep the full context]
    style C fill:#064e3b,stroke:#34d399,color:#ecfdf5
    style D fill:#064e3b,stroke:#34d399,color:#ecfdf5
    style E fill:#064e3b,stroke:#34d399,color:#ecfdf5
```

1. **Check completed work.** Once context reaches 20,000 tokens, inspect older completed history. Active work and the latest three tool rounds stay intact.
2. **Choose small cuts.** Combine eligible adjacent results into a completed span, or shorten an individual result. The current minimum is 1,000 source tokens; each replacement must reduce both estimated tokens and serialized size.
3. **Back up before changing anything.** Store exact originals in private session directories. If preservation fails, keep the original context.
4. **Save a stable replacement.** Preserve reasoning, tool calls, call/result pairs, message order, and the prefix before the cut. OpenCode persists and reuses the smaller window.
5. **Recall details when needed.** Checkpoints include a reference for `live_compact_recall`. Recall returns exact archived text without a summarization call. An optional case-sensitive literal `query` searches within that one reference from `offset` and returns the first match with a bounded context page. `live_compact_find` locates references in this session by exactly one of a literal `query` or an exact tool `callID`, returning only reference/offset locations (paged and budget-bounded) for use with recall — never archived text itself.

**Optional ingress (off by default).** With `ingress: true`, large eligible `read`/`glob`/`grep`/`shell` text results are backed up and shortened via `execute.after` before they enter the session, once they reach `ingressMinimumTokens` (default 8,000 estimated tokens). Only the model-visible `content` changes — structured `output`, `metadata`, shell exit notices, and the original call ID stay unchanged, and any backup or validation failure keeps the original result. This is not redaction: excerpts and the archived original can still contain the source text.

The goal is **lower context growth with useful prompt-cache reuse**. Editing a suffix can still cause cache misses, so fewer prompt tokens alone do not establish lower cost.

### What stays protected

- User requirements, system instructions, active or interrupted work, and recent tool rounds.
- Reasoning, tool-call arguments, identifiers, and valid call/result relationships.
- Unsupported or ambiguous output, failure details, existing checkpoints, and their active recovery references.
- Any parallel tool round that contains a protected, unsupported, or otherwise unrewritable result: no new span is archived from that round. The protected result stays in context unchanged — excluding it from a span archive is not redaction.
- Checkpoint excerpts keep read coordinates and truncation notices intact: a long read path is shortened within the excerpt budget without dropping its `lines`/`entries` suffix, and an entry that exceeds the 8,000-code-point span budget is skipped rather than truncated around protected coordinates or widening the budget.
- Older assistant prose containing explicit decision, constraint, blocker, next-step, or failure wording — including Chinese patterns such as 已定/已确认、否决、待确认/未决、约束/必须/不得、阻塞、下一步、失败 — stays intact. This is a keyword heuristic (ordinary narrative uses of 选择/决定/确认 alone do not block a cut), not semantic understanding.

OpenCode's automatic compaction stays enabled. The plugin can resume after native compaction. Switching provider or model uses OpenCode's fallback to original history.

[Read the architecture, safety rules, and limitations →](docs/architecture.md)

## Quick start

Use **Node.js 22.18+** and stock **OpenCode 2.2.6 or 2.6.7**; the integration gate accepts only those two versions. The current checkout is **not yet published to npm** — the npm instructions below install the published release, so use the local checkout section for the behavior described in this README.

### Install from npm

```sh
opencode plugin add opencode-live-compact
```

This installs the [npm package](https://www.npmjs.com/package/opencode-live-compact) into OpenCode's global configuration. Restart OpenCode after installation.

### Use the local checkout

```sh
git clone https://github.com/Haoming9527/opencode-live-compact.git
cd opencode-live-compact
npm ci
npm run build
```

In the project where you use OpenCode, add this to `opencode.jsonc`:

```jsonc
{
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-live-compact"
    }
  ]
}
```

Replace the path with your checkout. On Windows, use a path such as `E:/projects/opencode-live-compact`. Start OpenCode in that project and work normally.

### Defaults

| Setting | Default |
| --- | --- |
| Start checking context | 20,000 tokens |
| Minimum eligible source per cut | 1,000 tokens |
| Ordinary span size limit | 32,000 tokens |
| Retained checkpoint text | Up to 8,000 Unicode code points per span |
| Recent tool rounds preserved | 3 |
| Maximum cuts per completed-turn cycle | 3 |
| Inbound rewrite (`ingress`) | off (`false`) |
| Inbound minimum (`ingressMinimumTokens`) | 8,000 tokens |
| Cache-rebuild ratio limit (`maxCacheRebuildRatio`) | unset (no limit) |
| Recovery budget across sessions | 256 MiB |
| Extra model calls for local reductions | 0 |

Set overrides in the plugin entry's `options` object. [All configuration options →](docs/architecture.md#configuration)

Enable optional inbound rewriting like this (review archive handling first; in `dryRun` mode ingress is not registered at all):

```jsonc
{
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-live-compact",
      "options": { "ingress": true, "ingressMinimumTokens": 8000 }
    }
  ]
}
```

Recovery files live in private per-session directories. Before a backup would exceed the shared budget, cleanup removes the oldest retired backups toward 80% usage. Active checkpoints stay protected; if they leave insufficient room, the plugin keeps the full context. Archives saved for a queued replacement stay pending until that replacement is applied or released (built-in 10-minute lease, not a plugin option): a failed or abandoned plan retires only records it exclusively owns, shared and already-committed records are kept, and an expired lease is reclaimed the same way on a later prune — payload deletion still follows the retention and capacity rules above. If the catalog is empty while payload files remain, those session directories are moved intact to `quarantine/incident-…/` instead of being swept. There is no automatic re-indexing or recall from quarantine: manual recovery is limited to reading the preserved payload files directly, and moving them back while the index is still empty will quarantine them again on the next sweep.

## Checking plugin status

Ask OpenCode to call `live_compact_status` to see this session's latest planning or failure reason. Normal skips are logged once per reason change; storage and replay failures produce warnings even with `diagnostics: false`. Enable diagnostics for detailed JSONL measurements. Status also merges this session's persistent archive usage (records, bytes, active/pending/retired counts, and configured limits) from the on-disk catalog. That archive view survives restarts and is separate from the in-memory totals for the current plugin instance (applied batches/entries, estimated savings including separate ingress savings, recall/search outcomes, skip reasons), which are bounded to 128 sessions and reset on restart.

Recall reports `missing`, `expired`, `unreadable`, or `storage-unavailable` when it cannot recover text. Re-read the source instead of guessing omitted details. References from other sessions also report `missing` to preserve isolation. Active backups do not expire after seven days; that grace period applies only to retired records.

## Development and benchmarks

```sh
npm run typecheck
npm test
npm run test:integration
npm run test:compatibility
npm run check:dsh-drift
```

Integration tests launch stock OpenCode **2.2.6 or 2.6.7** (the gate accepts only those two) with a local scripted provider. They verify completed-turn timing, prefix preservation, exact recall, restart, backup failure, and continued operation after native compaction without paid model calls. Shell exit notices follow each host's format — `Exited with code N` on 2.2.6, `Exit code: N` on 2.6.7 — and are accepted only when the whole notice matches strictly and equals the recorded exit code.

`npm run test:compatibility` builds, then installs each gated version into an isolated prefix under `.runs/host-compatibility/` (the first install needs the npm registry) and runs the integration suite against that exact binary. `npm run check:dsh-drift` only reports whether the original DSH upstream has moved from the recorded baseline (exit `0` current, `1` update found, `2` network/API error) and never merges or writes. See [upstream differences and host-interface evaluation](docs/architecture.md#upstream-differences) and [benchmarks](benchmarks/README.md). The appendix describes current-source capabilities against a fixed upstream baseline; it is not a measurement result — historical benchmark results remain OpenCode 2.2.6-only measurements and do not prove ingress or find effects. [ROADMAP (repository file, not shipped in the npm package)](ROADMAP.md) lists the next executable steps.

The benchmark runner supports four suites:

| Suite | Workload |
| --- | --- |
| Short | 6 small JavaScript tasks |
| SemVer | 10 sequential feature-development stages |
| Aider Polyglot | 150 programming exercises across five languages |
| Web-Bench React | 20 dependent tasks building one application |

[Run any of the four locally or in Daytona →](benchmarks/README.md) · [Publish a new version](docs/publishing.md)

## Benchmark results

**150 programming exercises + 20 dependent React tasks.** Each suite used one continuous session per version, stock OpenCode **2.2.6**, **GPT-6 Luna**, and identical tasks and defaults. Run in Daytona on November 9, 2026. This historical comparison used 2.2.6 only; it is not a 2.6.7 result.

![Side-by-side results: both versions passed Aider 150/150 and Web-Bench 20/20. Live Compact estimated API cost was 14.3% and 42.1% lower respectively.](docs/assets/benchmarks-en.svg)

[Aider: logs and source data](benchmarks/results/2026-11-09-aider-150/README.md) · [Web-Bench: logs and source data](benchmarks/results/2026-11-09-webbench-react-20/README.md)

## License

Inspired by the ideas behind [DSH Live Compact](https://github.com/Tranquillitatis-Lab/dsh-live-compact).

[MIT licensed](LICENSE).
