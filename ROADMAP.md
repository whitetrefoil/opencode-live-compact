# ROADMAP

[返回项目概览](README.zh-CN.md) · 仓库文件，不随 npm 包发布。跟版与差异依据：[架构附录](docs/architecture.md#upstream-differences)、[benchmarks/README](benchmarks/README.md)。

## 下一步清单

- [ ] **L1 同任务 A/B 真实模型对比**：同一模型、任务与提示顺序，`ingress` 关闭 vs 开启；记录缓存（cached input / cache write）、召回（find/recall 次数与成功率）、质量（任务验收/测试结果）、耗时（事件时长与总时长分开记）、费用（注明估算口径，非账单）；执行后按 `benchmarks/README.md` 的证据晋升步骤留存结果（新结果目录默认被 `.gitignore` 忽略，须显式选入才进 VCS），再决定默认开关与 `ingressMinimumTokens`。**前置阻塞**：当前 runner 尚未透传插件 `options`（`benchmarks/run.ts` 无对应参数、`benchmarks/runner/arm.ts` 硬编码诊断三项配置），需先实现 runner 的插件 `options` 透传（或明确可复现的外层配置注入）才能开启 `ingress` 对照。
- [ ] **按 provider/model 调整本地确定性压缩策略**：探索按 provider/model 覆盖 `minimumContextTokens`、`ingressMinimumTokens`、`protectedToolRounds`、`maxCacheRebuildRatio`（未实现）；按父任务、工具、窗口分层分析即时回读、区间并集覆盖率、任务质量与费用，避免单一父任务主导结论。Penro Loop 的 λ 证据只有对照意义，与本地 `R≤kS` 不可换算，见 [Penro Loop 与本地策略笔记](docs/model-compaction-research.md)；真实 A/B 仍受首项 runner `options` 透传前置约束，付费调用须另行授权。
- [ ] **P6 逐格式扩围**：对 Vitest/Jest、`go test`、pytest、ESLint/Oxlint、构建错误逐项走真实日志样本 → 固定命令签名 → 完整性核对（计数/退出码一致、每条失败全文可核对，不全保留原文）→ 双版本兼容矩阵；优先真实使用且格式稳定的格式。
- [ ] **跟版门禁**：对外发布或向他人分发可安装版本前跑 `npm run test:compatibility`（2.2.6/2.6.7 双版本矩阵）；定期跑 `npm run check:dsh-drift`，出现 UPDATE 时按附录基线流程手工评估后再更新基线。

## 限制与重评条件

| 项 | 当前限制 | 重评条件 |
| --- | --- | --- |
| 入站改写（L1） | 默认关闭，`dryRun` 下不注册；仅 stock `read`/`glob`/`grep`/`shell` 纯文本 `content`（1–2 块），先备份后替换，`output`/`metadata`/退出提示不变；非脱敏，敏感原文仍在归档中，并可能经结果自带的 `output` 字段保留（无该字段时不存在） | 以同任务真实 A/B 对比决定是否调整默认开关与门槛 |
| 检索（find） | 仅当前会话已提交且活跃的归档；单次扫描 ≤64 条/2 MiB，默认 10、最多 50 命中，游标续扫；旧格式或不可严格校验的片段跳过并计数 | 扫描预算/分页口径变化时同步 architecture 与基准说明 |
| 轮中小切、高压排空 | 宿主契约：无同步区间替换/兄弟工具独占保证，`session.compact` 下一边界处理且可能合并 | 宿主提供可持久替换且带同步边界与工具配对保证的接口，并经双版本验证 |
| L3 主动阶段折叠 | 宿主契约 + 成本：需模型回合，`context` 仅临时请求、`experimental.step` 只能追加 | 接口可持久等价实现、成本可控并通过同任务对比 |
| 完整 Penro 动态费率学习 | 成本 + 许可：需可靠费率来源与学习机制；Apache Penro 代码不照搬 | 有可靠费率来源、独立实现路径与许可合规评估 |
| DSH 专属机制 | 引擎、PTC、`dsh-compaction-weave`、V4 repair、Shadow 协议与本项目宿主/存储不通用，不照搬 | 出现 OpenCode 等价接口与真实需求时重新评估 |

历史基准仍为 OpenCode 2.2.6 单版本测量，不外推至 2.6.7 或新增能力；新增能力以双版本矩阵与真实夹具为准。
