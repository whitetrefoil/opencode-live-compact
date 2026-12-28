# AGENTS.md

<!-- sync-agent-guidance:v1:start -->
## 项目定位

OpenCode V2 的确定性增量上下文压缩插件，使用 TypeScript ESM，提供插件与 TUI 入口。本仓库为 `Haoming9527/opencode-live-compact` 的 fork（fork 仓库 `whitetrefoil/opencode-live-compact`），当前经本地路径加载使用，暂不自行发布 npm 包（npm 上同名 `opencode-live-compact` 为上游发布版本，不含本 fork 改动）。

## 事实源与验证

- Node 版本、依赖和命令以 `package.json` 为准。常用验证：`npm run build`、`npm run typecheck`、`npm test`；`npm run test:integration` 使用真实本机 OpenCode。宿主门禁版本以 `benchmarks/runner/opencode.ts` 为准（当前 2.2.6、2.6.7）：runner 导出版本列表与版本校验/启动入口，`tests/plugin.integration.ts` 与 `scripts/check-host-compatibility.ts` 共同使用该入口；兼容脚本从 runner 派生版本列表，并通过 `OPENCODE_BIN`/`OPENCODE_EXPECTED_VERSION` 驱动集成测试。`npm run test:compatibility` 先构建，再把门禁版本隔离安装到 `.runs/host-compatibility/`（首次需 npm registry 网络），并用对应二进制跑集成测试。`npm run check:dsh-drift` 联网只读查询 GitHub API 比对原版 DSH 基线（退出码 `0` 当前 / `1` 有更新 / `2` 网络或 API 错误；不自动合并、不写文件）。
- 架构与恢复语义见 `docs/architecture.md`，基准流程见 `benchmarks/README.md`；`docs/publishing.md` 为上游 v0.2.0 发布流程存档参考（本 fork 暂不自行发布 npm，未来若恢复发布须先按其顶部说明更新）。用户可见行为、默认值或恢复语义变化时，同步 `README.md`、`README.zh-CN.md` 与相关文档。
- `benchmarks/results/` 是历史基准证据，不按普通临时输出清理或改写；新结果目录默认被 `.gitignore` 忽略（当前仅白名单 `2026-11-09-aider-150` 与 `2026-11-09-webbench-react-20`），须按 `benchmarks/README.md` 的显式晋升步骤选入后才进 VCS；常规运行输出在 `.runs/` 等忽略目录。

## 高风险契约与修改联动

- 上下文替换必须先形成可恢复备份，再通过前缀/哈希、工具配对、活跃工具调用与系统消息校验；备份失败、容量不足或校验失败时保留原上下文。`src/hooks/ingress.ts` 的 `execute.after` 入站改写是第二条备份优先写路径（`dryRun` 下不注册，只缩短模型可见 `content` 而保留 `output`/`metadata`，失败或备份不成功保留原文）。`src/recovery/integrity.ts` 的 `canonicalPrefixHash` 忽略无持久 `id` 的请求级 `user` 消息，并将其余消息按宿主语义字段投影（忽略 hook 附加的 `sessionID`/`agent`/`cache` 等字段）后与顺序一起参与哈希，`src/hooks/replacement.ts` 与 `src/engine/span.ts` 回放共用。相关修改联动检查 `src/hooks/replacement.ts`、`src/hooks/ingress.ts`、`src/engine/span.ts`、`src/recovery/integrity.ts`、`src/recovery/store.ts` 与恢复/故障测试。
- 媒体边界是共享契约：含 `media` part 或 tool-result `file` 项的消息本身永不为 target；最后一个媒体消息及其之前内容留在不可变前缀，只有其后合格文本可切分（individual 与 spans 共用同一过滤，span 起点须晚于该边界，媒体不进入 span 归档）；应用时以 event 视图复核，若最后一个媒体消息位于首个改动消息或其后则安全全量回放。`canonicalPrefixHash` 中 media 走全字段兜底投影、tool-result 的 `result` 整体参与哈希（file 项不剥离）。媒体 token 本地估算仍为 0 是已知限制，但媒体不进入重建 suffix。含时序 system 指令更新的会话仍整会话跳过，规划原因暂仍为 `protected-instructions-or-media`（仅 system 分支使用）。相关修改联动检查 `src/hooks/replacement.ts`、`src/engine/eligibility.ts`、`src/engine/span.ts`、`src/recovery/integrity.ts`、`src/hooks/context.ts`、测试与双语 README。
- `recovery-v1` 归档可能含敏感原文。不得弱化私有目录权限、realpath/lstat/O_NOFOLLOW/硬链接防护与跨会话隔离；SQLite、`sessions/`、`quarantine/` 作为同一恢复单元处理，避免部分恢复或清理造成失配。
- `lc1_<32 hex>` 引用格式及恢复 payload schema 变化时，同步 `src/recovery/integrity.ts`、`src/recovery/payloads.ts`、`src/recovery/restore.ts`、`src/index.ts` 及相关测试。`src/recovery/search.ts` 在检索侧复刻了 span heading/recipe 与活跃/可重写校验，因此除引用与 payload schema 外，payload/recipe version、span heading、identity 组成（如 partID 参与方式）、归档活跃/提交状态语义变化时，也必须同步 `src/recovery/search.ts`、`src/engine/span.ts`、`src/engine/checkpoint.ts` 及检索再校验与相关测试（`archive-search`、`recall-search` 等）。
- checkpoint 标记与压缩阈值在引擎、hooks、配置、文档和测试间共享；变更时搜索所有引用并同步，不能只改单一策略路径。须区分 historical 与 inbound 两类 checkpoint 标记及其对后续可压缩边界 floor 的影响（仅 historical 及 span 标记推进 floor，inbound 标记不阻断更早结果，但任一省略标记不得重复压缩或进入 span）；同步范围点名 `src/engine/checkpoint.ts`、`src/engine/reducer.ts`、`src/hooks/replacement.ts`、`src/hooks/ingress.ts`、配置、文档与测试。
- 子会话首轮门槛 `childFirstTurnMinimumContextTokens` 为可选配置（安全整数 1–2,000,000，未设置/非法即不启用）：仅在可靠确认的子会话首轮提高检查门槛且以 `max(普通门槛, 配置值)` 钳制、绝不降门槛；确认条件为首个执行段历史形状（单条初始 user 后跟助手步，无此前 idle/compaction/synthetic/意外条目/助手 error/后台工作）、`session.get` 命中本会话且有效 `parentID` 非 fork、有效窗口（已知正 `limit.context` 与存在时可用正 `limit.input` 的更紧值；`input` 存在但非法同样回退）高于提高后门槛且当前上下文低于该窗口 75%，任一不确定（含查询失败、窗口未知/高压）一律回退常规 `minimumContextTokens`，生效时跳过原因 `below-child-first-turn-threshold`；判定逻辑在 `src/hooks/child-threshold.ts`，变更时同步 `src/config.ts`、`src/hooks/replacement.ts`、配置表、双语 README 与相关测试。`100,000` 与 `maxCacheRebuildRatio` 的 `8` 仅为可选试验值，不是默认值或实测最优，不写入本机配置、不承诺省钱。
- individual 与 spans 的保留后缀估算共用规范化口径（`normalizedSuffixSizes`/`normalizedTokensAfterPart`，按原始消息下标索引、滤除消息零贡献，`src/hooks/context.ts`、`src/hooks/replacement.ts`、`src/engine/span.ts`，原始 `suffixSizes` 仅继续用于上下文门槛总量）；其过滤直接复用 `src/recovery/integrity.ts` 的谓词（`isRequestOnlyUser`/`isPhaseReminderPart`），不得在 `context.ts` 另写一份过滤规则。`maxCacheRebuildRatio` 默认仍未设置（不限制），仅影响排序/预算估算，不影响安全校验。
- ingress/recall 诊断字段仅在 `diagnostics` 启用时写入 JSONL 行（内存状态存同一净化口径字段，不含原文、路径、查询、callID 或原始引用）：`src/metrics/collector.ts` 的净化门与 `src/metrics/archive-key.ts` 白名单（`archiveKey` 为引用派生的 32 位小写 hex 摘要、非原引用且不可用于 recall；ingress 的 stock `tool`/`originalChars`/`previewChars`，recall 成功页的 `offset`/`returnedChars`（本页码点数）/`totalChars`（整份归档原文码点总长）/`hasMore`/`queryMode`，失败行仅 `queryMode` 与可派生时的 `archiveKey`，故失败未必有 key、也无页面区间；字符数均为 Unicode 码点）变更时同步调用方（ingress/recall 报告点）、`src/index.ts` 工具层与相关测试。同一引用跨事件/跨重启得同一 `archiveKey`，按归档计数时须按 key 去重、不得按行计数。
- 宿主版本门禁与 shell 退出提示字符串属于外部兼容契约；变更时同步 `src/engine/eligibility.ts`、`scripts/check-host-compatibility.ts`、`.github/workflows/compatibility.yml`、`docs/publishing.md`（顶部说明/门禁注记）、集成/基准测试和文档。DSH 基线联动：`DSH_BASELINE` 或漂移检查语义变更时，同步 `scripts/check-dsh-drift.ts`、`benchmarks/README.md`、`docs/architecture.md` 附录与 `.github/workflows/dsh-drift.yml`。

## 投入策略（L2 稳健型）

项目在用户的本机 OpenCode 进程内运行（当前主要以本地源码路径加载使用，暂不自行发布 npm）；恢复归档可能包含敏感原文，故障主要影响本地上下文、数据可靠性与可恢复性。常规替换失败可回退，但清理和恢复错误可能丢失数据。

- 所有改动保持规范、清晰可读、可维护、职责清晰、低耦合和正确，做好基本错误处理、提示与必要验证，消除明显可避免的隐患；不借机重构或过度工程。
- 基线之外重点投入数据可靠性、权限隔离、兼容、可恢复性和相关边缘/故障验证；不自动追求企业级并发、性能、遥测或合规建设。
- 低成本且不扩范围的问题顺手处理。额外调研、设计、实现、验证或长期维护投入，按发生概率、影响和成本权衡；只有重大取舍、不可逆操作或安全、权限、数据、部署及外部兼容冲突需要询问。
- 不值得额外投入的问题跳过且不单独询问；完工时仅简述自然发现且有实际意义的未处理问题及原因，不主动找问题凑报告。

本地工作区在根 /.dev/（不进 VCS，按需创建，正式代码与构建不依赖）：
- designs/ 放供挑选的方案原型；materials/ 放原始素材；reviews/ 放代码审查结果；plans/ 放开发计划；根下可放其他临时文件。
- 不主动清理既有内容，尤其保留 materials/ 原始素材；采纳且需长期保存的内容整理到正式位置留存。

开发结论日志在 .ai-docs/devlog/YYYY.md（进 VCS，非现行政策，默认不读）：
- 讨论或任务结束前，若形成值得长期保留的结论（丢失易重复讨论/调查或误解意图，如重要取舍、方案否决或搁置、妥协技术债、难推导的调查结论、推翻修正或用户要求），追加一事一条；不记未确认推测、过程流水、常规变更、已有事实重复或敏感内容。
- 条目含日期与可搜索主题，以结论和理由为主，必要时写备选、前提与重评条件，通常 100–300 字。
- 仅在历史追问、推翻重要设计、看似不合理可能有意或重评旧方案时，先关键词搜索再读相关条目；修正用追加条目，不改写旧条目。
<!-- sync-agent-guidance:v1:end -->
