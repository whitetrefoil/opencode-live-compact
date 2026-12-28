# OpenCode Live Compact · 边做边压

**边工作，边控制上下文增长。**

[English](README.md) · **简体中文**

[![OpenCode 2.2.6 | 2.6.7](https://img.shields.io/badge/OpenCode-2.2.6%20%7C%202.6.7-blue)](docs/architecture.md)
[![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)](package.json)
[![Node.js 22.18+](https://img.shields.io/badge/Node.js-%E2%89%A522.18-417E38?logo=nodedotjs&logoColor=white)](package.json)
[![MIT license](https://img.shields.io/badge/License-MIT-22C55E)](LICENSE)
[![npm](https://img.shields.io/npm/v/opencode-live-compact?color=8cdb9f)](https://www.npmjs.com/package/opencode-live-compact)

[测试结果](#测试结果) · [快速开始](#快速开始) · [工作原理](#工作原理) · [完整配置（英文）](docs/architecture.md#configuration) · [运行测试（英文）](https://github.com/whitetrefoil/opencode-live-compact/blob/main/benchmarks/README.md)

一段对话做久了，读过的文件、跑过的命令和工具输出会越积越多。**Live Compact** 是原生 OpenCode 插件：每轮成功结束后检查历史，把能安全收短的内容整理一下。这一步在本机完成，无需额外请求模型。只替换选中的内容，切点前面的前缀保持原样；整理前备份原文，备份失败就保留完整上下文。

**我们想解决的问题：不要等到上下文窗口快满了，才集中处理不断堆积的历史，让工作被一次大压缩打断。** Live Compact 在对话过程中持续寻找安全的小幅缩减机会，边做边压，控制上下文增长。

## 终端上下文和原文恢复

![OpenCode 终端显示压缩前后的上下文用量，以及模型读取归档原文的过程和结果。](docs/assets/terminal-demo.gif)

输入框上方的进度条显示当前模型已用的上下文。压缩后，`~` 表示本地估算，直到 OpenCode 返回新的实际用量。模型调用 `live_compact_recall` 时，终端会显示读取状态（`Retrieving…`，随后为取回的字符数 `Retrieved N characters`，还有更多时附 `· more available`）或失败原因——包括无匹配与非法查询的专属标签（`Recall · no match`、`Recall · invalid query`），以及范围非法和 missing/expired/unreadable/storage-unavailable；未知或畸形结果回退为笼统的 `Recall result unavailable`。`live_compact_find` 有独立的终端标签（运行中 `Searching…`，成功显示 `Found N matches`，`incomplete` 时附 `· more available`，已知失败显示 `Search · invalid input` 等固定状态标签；出错显示 `Search did not complete`，中断显示 `Search interrupted`，其余回退 `Search result unavailable`）。两类标签只显示计数和固定状态，不显示查询词、callID 或归档原文，并与 recall 标签一样进入终端状态区（宽屏换行、窄屏用 `·` 拼接）。

诊断卡片保留 Node TAP 的测试计数及每项失败的完整详情。对于纯文本 TypeScript 编译报告，卡片逐条保留错误码、诊断原文和报告中给出的文件位置。如果无法确认每一项失败，或卡片放不下完整诊断，插件会保留原始输出。

## 工作原理

```mermaid
flowchart LR
    A[一轮工作成功结束] --> B[检查上下文与可压缩历史]
    B --> C[在本地备份规范化持久原文]
    C --> D[收短选中的内容]
    D --> E[OpenCode 保存较小的上下文窗口]
    E --> A
    C -. 备份失败 .-> F[保留完整上下文]
    style C fill:#064e3b,stroke:#34d399,color:#ecfdf5
    style D fill:#064e3b,stroke:#34d399,color:#ecfdf5
    style E fill:#064e3b,stroke:#34d399,color:#ecfdf5
```

1. **检查已完成的工作。** 默认在上下文达到 20,000 token 后开始检查。正在进行的工作和最近三个工具轮次保持完整。
2. **选择安全的小幅缩减。** 可以收短单个结果，也可以把相邻的合格内容组成一个已完成片段。当前默认每刀至少涉及 1,000 个来源 token；替换后必须同时减少估算 token 和序列化字节数。两条路径共用同一规范化保留后缀估算，用于排序与可选的 `maxCacheRebuildRatio` 预算（默认未设置，即不限制）。可选的 `childFirstTurnMinimumContextTokens`（安全整数 1–2,000,000）只提高子会话首轮的检查门槛、绝不降低常规门槛，且仅在可靠确认时生效（首个执行段仅一条初始 user、无此前 idle/compaction/续接、有效 `parentID` 且非 fork、有效窗口（已知正 `context` 上限与存在时可用正 `input` 上限中更紧者）高于提高后门槛、上下文未达该窗口 75%）；未设置、非法或任一环节不确定时，仍用常规门槛。
3. **先备份，再修改。** 所选片段的精确原文（持久消息的宿主语义字段，不含请求级注入与 hook 附加字段）保存在私有的会话目录中。保存失败，就不应用这次压缩。
4. **保持稳定的上下文。** 推理内容、工具调用、调用与结果配对、消息顺序及切点前的前缀保持不变。前缀哈希（`canonicalPrefixHash`）忽略没有持久 `id` 的请求级临时 `user` 消息，并只比较宿主语义字段（忽略其他插件在 `context` 阶段附加的 `sessionID`/`agent`/`cache` 等字段）；切点之前的前缀或所选片段内，带持久 `id` 的 `user` 消息、其他消息的内容或 ID、`providerMetadata` 或顺序变化仍会导致回放校验失败并保留完整上下文。OpenCode 保存并复用较小的上下文窗口。
5. **需要时恢复细节。** 检查点附有 `live_compact_recall` 引用，可以取回精确原文，无需额外调用模型生成摘要。可选的 `query` 可在该单个引用内从 `offset` 起做大小写敏感的字面搜索，返回首个匹配及有界上下文页。`live_compact_find` 可在本会话内按字面 `query` 或精确工具 `callID` 二选一查找引用，只返回引用/偏移位置（分页且有预算限制），供配合 recall 使用，不返回归档原文。

**可选入站改写（默认关闭）。** 开启 `ingress: true` 后，达到 `ingressMinimumTokens`（默认估算 8,000 token）的合格 `read`/`glob`/`grep`/`shell` 纯文本结果会先备份原文，再经 `execute.after` 在进入会话前缩短模型可见文本。仅 `content` 改变——结构化 `output`、`metadata`、shell 退出提示与原 callID 保持不变，备份或校验失败则保留原结果。这不是脱敏：摘录与归档原文仍可能包含源文本，未改变的 `output` 字段本身也仍可能包含原文（缩短的是模型可见的 `content`）。

目标是**减少上下文增长，同时尽量保留有效的提示词缓存复用**。修改后缀仍可能产生缓存未命中，因此不能只凭输入 token 变少，就认定费用一定下降。

### 哪些内容会保留

- 用户要求、系统指令、正在进行或被中断的工作，以及最近的工具轮次。含时序系统指令更新的会话整会话跳过 L2。
- 媒体消息（含 `media` part 或含 `file` 项的工具结果）：最后一个此类消息及其之前内容留在不可变前缀，只有其后的合格文本可被切分。媒体本身永不是切分目标，也不进入片段归档；应用时若媒体出现在首个改动消息或其后，则全量回放并保留完整上下文。
- 推理内容、工具调用参数、标识符，以及有效的调用与结果配对。
- 不支持或无法可靠判断的输出、失败详情、已有检查点，以及仍被使用的恢复引用。
- 任何包含受保护、不支持或无法重写结果的并行工具轮次：不会从该轮次新建片段归档。受保护结果会原样留在上下文中——不把它写入片段归档并不等于脱敏。
- 检查点摘录保持读取坐标与截断提示完整：长读取路径在摘录预算内缩短，但不丢弃其 `lines`/`entries` 后缀；超过每片段 8,000 码点预算的条目会被跳过，不会截断受保护坐标硬塞，也不会放宽预算。
- 含明确决策、约束、阻塞、下一步或失败表述的旧回复保持完整，包括中文启发式（如已定/已确认、否决、待确认/未决、约束/必须/不得、阻塞、下一步、失败等）。这是关键词启发式（普通叙述中的选择/决定/确认本身不阻断压缩），不是语义理解。

OpenCode 的自动压缩仍然开启；原生压缩后，插件可以继续工作。切换供应商或模型时，使用 OpenCode 从原始历史重建上下文的回退机制。

[架构、安全规则与限制（英文）→](docs/architecture.md)

## 快速开始

需要 **Node.js 22.18+** 和官方原版 **OpenCode 2.2.6 或 2.6.7**；集成门禁只接受这两个版本。本 fork **当前暂不自行发布 npm 包**，详见下方「从 npm 安装」一节的说明；要使用本文所述的行为，请从下方本地源码一节加载。

### 从 npm 安装

> **注意：** npm 注册表上的 `opencode-live-compact` 是上游作者（`Haoming9527`）发布的包，**不包含**本 fork 的后续改动（可选入站改写、`live_compact_find`、OpenCode 2.6.7 门禁支持等）；本 fork 当前不发布自己的 npm 包，要使用本文描述的行为，请改用下方本地源码加载。

```sh
opencode plugin add opencode-live-compact
```

此命令将 [npm 包](https://www.npmjs.com/package/opencode-live-compact) 安装到 OpenCode 的全局配置中。安装后请重启 OpenCode。

### 从本地源码加载

```sh
git clone https://github.com/whitetrefoil/opencode-live-compact.git
cd opencode-live-compact
npm ci
npm run build
```

在你使用 OpenCode 的项目中，将以下配置加入 `opencode.jsonc`：

```jsonc
{
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-live-compact"
    }
  ]
}
```

把路径换成此插件源码目录的绝对路径。Windows 可以使用 `E:/projects/opencode-live-compact` 这样的写法。然后在配置所在项目启动 OpenCode，正常工作即可。

### 默认设置

| 设置 | 默认值 |
| --- | --- |
| 开始检查上下文 | 20,000 token |
| 每刀最少涉及的来源内容 | 1,000 token |
| 普通片段大小上限 | 32,000 token |
| 检查点保留文本 | 每片段最多 8,000 个 Unicode 码点 |
| 保留最近的工具轮次 | 3 |
| 每次完成轮次最多压缩 | 3 刀 |
| 入站改写（`ingress`） | 关闭（`false`） |
| 入站门槛（`ingressMinimumTokens`） | 8,000 token |
| 缓存重建比例上限（`maxCacheRebuildRatio`） | 未设置（不限制；0、负数或非有限值也不限制） |
| 子会话首轮门槛（`childFirstTurnMinimumContextTokens`） | 未设置（不改变；仍用上方常规门槛） |
| 所有会话共用的恢复预算 | 256 MiB |
| 本地缩减需要的额外模型调用 | 0 |

`100,000`（用于 `childFirstTurnMinimumContextTokens`）与 `8`（用于 `maxCacheRebuildRatio`）只是可选试验值，不是默认值，也不是实测最优；这些设置不承诺省钱。

可以在插件配置的 `options` 对象中覆盖这些默认值。[完整配置说明（英文）→](docs/architecture.md#configuration)

可选入站改写的开启方式如下（先确认归档处理方式再开启；`dryRun` 模式下入站改写完全不注册）：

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

恢复文件按会话存放在私有目录中。新备份将超出共享预算时，先清理最旧的、已不再被引用的备份，尽量降至 80% 使用量。仍被检查点使用的原文不会删除；如果因此无法腾出空间，就保留完整上下文。为排队的替换保存的归档会保持待提交状态，直到该替换被应用或释放（内置租约 10 分钟，不是插件配置项）：计划失败或被放弃时，只退役该计划独占的记录，共享或已提交的记录保留；租约到期也在后续清理时按同样方式回收——但原文文件的实际删除仍遵循上面的保留期与容量规则。只有索引（SQLite catalog）完全为空但原文文件仍在时，这些会话目录才会被完整移入隔离区 `recovery-v1/quarantine/incident-…/`，而不是被清扫掉；索引非空但过期时走正常清扫，未登记的原文文件会被当作孤儿删除。因此 SQLite catalog 与 `sessions/` 原文树必须按同一时点成对备份/恢复，只回滚一侧不受支持，部分回滚可能丢失原文。隔离区没有自动重建索引或从中恢复原文的路径：人工恢复只能直接读取保留下来的原文文件；当索引仍为空时，把它们移回原处，下一次清扫还会再次隔离。

## 状态与恢复诊断

让 OpenCode 调用 `live_compact_status`，即可查看当前会话最近的规划或失败原因。默认会记录跳过原因，连续重复原因不刷屏；存储或回放失败会发出警告，无需开启 `diagnostics`。详细 JSONL 指标仍需开启诊断，下述入站/回读诊断字段也仅在开启诊断时写入。诊断行只带结构化字段，不含归档原文、查询词、callID 或原始 recall 引用：ingress 另有白名单内的 stock `tool` 名、`originalChars`/`previewChars`（Unicode 码点数）；recall 成功页另有 `offset`、`returnedChars`（本页码点数）、`totalChars`（整份归档原文的码点总长）、`hasMore`、`queryMode`，失败时仅有 `queryMode`，以及引用有效可派生时的 `archiveKey`。成功行带 `archiveKey`：它是由引用派生的 32 位小写十六进制摘要（本身不是引用，不能用于 recall）；同一归档在 ingress、各 recall 页与重启后得到同一 key，可据此关联事件，但按不同归档计数时须按 `archiveKey` 去重。状态结果还合并本会话的持久归档用量（记录数、字节、活跃/待提交/已退役计数与配置限额，其中 `pending` 仅计有效租约内的待提交记录），该归档视图跨重启保留，与当前插件实例内的内存统计（已应用批次/条目、估算节省含单列入站估省、召回/检索结果、跳过原因，上限 128 会话且重启清零）是两类不同数据；catalog 读取失败时返回的 `archive` 为 `{ "unavailable": true }`，内存统计仍正常返回。

无法恢复时，工具会返回 `missing`、`expired`、`unreadable` 或 `storage-unavailable`；`offset` 为负、非整数或超出原文末尾（或 `limit` 小于 1）返回 `invalid_range`，带 `query` 搜索时从 `offset` 起无匹配返回 `no_match`、查询为空或超过 256 个码点返回 `invalid_query`；并提示重新读取源文件，不要猜测被省略的内容。其他会话的引用同样返回 `missing`，避免泄露归属信息。七天保留期只针对已退役备份，活跃引用不会因此过期。


## 开发与测试

```sh
npm run typecheck
npm test
npm run test:integration
npm run test:compatibility
npm run check:dsh-drift
```

集成测试通过本地脚本供应商启动官方 OpenCode **2.2.6 或 2.6.7**（门禁只接受这两个版本），验证轮次完成时机、前缀保留、精确恢复、重启、备份失败，以及原生压缩后的继续运行，不产生付费模型调用。shell 退出提示遵循各宿主的格式——2.2.6 使用 `Exited with code N`，2.6.7 使用 `Exit code: N`——只有整段提示严格匹配且与记录的退出码一致时才被接受。

`npm run test:compatibility` 会先构建，再把每个门禁版本隔离安装到 `.runs/host-compatibility/`（首次安装需要 npm 注册表网络），并用该精确二进制运行集成测试。`npm run check:dsh-drift` 只报告原版 DSH 是否偏离已记录基线（退出码 `0` 当前、`1` 有更新、`2` 网络/API 错误），不自动合并、不写文件。详见[上游差异与宿主接口评估](docs/architecture.md#upstream-differences)与[基准说明](https://github.com/whitetrefoil/opencode-live-compact/blob/main/benchmarks/README.md)。附录描述的是当前源码能力与固定上游基线的对照，不是实测结论——历史基准结果仍是 OpenCode 2.2.6 单版本测量，不能证明入站改写或 find 的实测效果。[ROADMAP（仓库文件，不随 npm 包发布）](https://github.com/whitetrefoil/opencode-live-compact/blob/main/ROADMAP.md) 列出下一步可执行事项。

基准运行器支持四组测试：

| 测试组 | 内容 |
| --- | --- |
| Short | 6 个小型 JavaScript 任务 |
| SemVer | 10 个连续的功能开发阶段 |
| Aider Polyglot | 五种编程语言的 150 道题 |
| Web-Bench React | 构建同一个应用的 20 个依赖任务 |

[在本地或 Daytona 运行这四组测试（英文）→](https://github.com/whitetrefoil/opencode-live-compact/blob/main/benchmarks/README.md) · [发布流程（上游历史参考，本 fork 暂不适用；英文）](https://github.com/whitetrefoil/opencode-live-compact/blob/main/docs/publishing.md)

## 测试结果

**150 道编程题 + 20 个相互依赖的 React 任务。** 每组测试中，两个版本各用一个连续会话，使用官方原版 OpenCode **2.2.6**、**GPT-6 Luna**，题目、顺序及默认设置一致。于 **2026 年 11 月 9 日**在 Daytona 运行。这组历史结果只测试了 2.2.6，不是 2.6.7 结果。

![并排对比：两个版本均通过 Aider 150/150 和 Web-Bench 20/20。Live Compact 的估算 API 费用分别降低 14.3% 和 42.1%。](docs/assets/benchmarks-zh-CN.svg)

[Aider：日志与原始数据（英文）](https://github.com/whitetrefoil/opencode-live-compact/blob/main/benchmarks/results/2026-11-09-aider-150/README.md) · [Web-Bench：日志与原始数据（英文）](https://github.com/whitetrefoil/opencode-live-compact/blob/main/benchmarks/results/2026-11-09-webbench-react-20/README.md)

## 许可

本项目受 [DSH Live Compact](https://github.com/Tranquillitatis-Lab/dsh-live-compact) 的设计理念启发。

采用 [MIT 许可证](LICENSE)。
