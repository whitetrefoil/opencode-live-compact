# AGENTS.md

<!-- sync-agent-guidance:v1:start -->
## 项目定位

OpenCode V2 的确定性增量上下文压缩插件，使用 TypeScript ESM，提供插件与 TUI 入口。

## 事实源与验证

- Node 版本、依赖和命令以 `package.json` 为准。常用验证：`npm run build`、`npm run typecheck`、`npm test`；`npm run test:integration` 使用真实本机 OpenCode，支持版本与门禁以 `tests/plugin.integration.ts` 和 `benchmarks/runner/opencode.ts` 为准。
- 架构与恢复语义见 `docs/architecture.md`，手工发布流程见 `docs/publishing.md`。用户可见行为、默认值或恢复语义变化时，同步 `README.md`、`README.zh-CN.md` 与相关文档。
- `benchmarks/results/` 是历史基准证据，不按普通临时输出清理或改写；常规运行输出按 `.gitignore` 中的项目规则处理。

## 高风险契约与修改联动

- 上下文替换必须先形成可恢复备份，再通过前缀/哈希、工具配对、活跃工具调用与系统消息校验；备份失败、容量不足或校验失败时保留原上下文。相关修改联动检查 `src/hooks/replacement.ts`、`src/recovery/store.ts` 与恢复/故障测试。
- `recovery-v1` 归档可能含敏感原文。不得弱化私有目录权限、realpath/lstat/O_NOFOLLOW/硬链接防护与跨会话隔离；SQLite、`sessions/`、`quarantine/` 作为同一恢复单元处理，避免部分恢复或清理造成失配。
- `lc1_<32 hex>` 引用格式及恢复 payload schema 变化时，同步 `src/recovery/integrity.ts`、`src/recovery/payloads.ts`、`src/recovery/restore.ts`、`src/index.ts` 及相关测试。
- checkpoint 标记与压缩阈值在引擎、hooks、配置、文档和测试间共享；变更时搜索所有引用并同步，不能只改单一策略路径。
- 宿主版本门禁与 shell 退出提示字符串属于外部兼容契约；变更时同步 `src/engine/eligibility.ts`、集成/基准测试和文档。

## 投入策略（L2 稳健型）

项目面向公开 npm 用户，在用户本机 OpenCode 进程内运行；恢复归档可能包含敏感原文，故障主要影响本地上下文、数据可靠性与可恢复性。常规替换失败可回退，但清理和恢复错误可能丢失数据。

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
