# Changelog

## 2.0.0 — 2026-12-24

### 新增

- **神经召回**：可选本机 `neural-cortex` 服务提供 392 维 `ExpandableMicroMoE` 重排；冷启动/超时/降级时自动回退到 v1.3.4 同步排序。支持 NREM 质量闸、经验 replay、权重快照与跨结构回滚。
- **REM 与分支治理**：梦境可使用隐空间碰撞素材；最多 4 个微型分支可扩张/剪枝，但只作为待审提案，必须经 `/evolve approve` 或显式回滚命令执行。
- **神经直觉与语感**：独立 `SubconsciousIntuitionNet`，全局 64 维潜状态经 GRU 演进，从真实下一轮反应学习 affect/voice 弱标签、本能反馈与睡眠余韵；异步上下文只增加最多 3 条自然语言软提示和紧凑 Top-K 本能焦点。
- **轻量监视器与双语**：顶部神经皮层状态徽章、基础/融合情绪、潜状态活跃度、Neural REM 折叠明细、Micro-MoE 分支概览、held/提案提示；仅永续记忆模式会话渲染，切换即清理；`zh`、`en` 键集合对齐。
- **运维脚本**：`scripts/neural-cortex.mjs` 与 `npm run cortex:start/stop/status/doctor`；自动探测 Python，后台启动/停止，状态与只读自检。PID 与日志只写 cortex 运行时目录；健康检查校验 `neural-cortex` 指纹。
- **隔离样本运维**：`/evolve status` 显示 held 数，`/evolve clear-held [recall|intuition|all] [--release]` 可删除或释放；`/init`、`/memory` 增加神经模式概览。
- **零破坏升级**：启动阶段对已有用户资产只读；v1.3.4 目录的 config、技能、语感、白板与旧梦境文件升级前后哈希不变；旧 SQLite 幂等补新表和 `neural_rem` 列。
- **版本与文档**：包版本与 build 标识统一为 `2.0.0`；新增虚构 Neural REM 样例与升级验收测试。

### 配置

- 扩展 `neuralCortex`：召回重排/训练/REM/治理字段，以及直觉相关的 `intuitionEnabled`、`intuitionTimeoutMs`、`intuitionBlendWeight`、`instinctTopK`、`intuitionMinTrainBatch`、`maxIntuitionLossRegression`、`sleepLatentDecay`、`sleepAfterglowWeight`。全部有界归一化并提供默认值。
- 新增 SQLite 表 `neural_training_buffer`、`neural_intuition_buffer`（JSON fallback 同语义数组）。

### 兼容性

- v1.3.4 的同步 API：`recall`、`renderContext`、`renderEphemeral` 签名与返回语义不变；旧 smoke 断言不改。
- 不安装 Python/未启动服务时全部核心功能可用：召回、本能、日程、梦境、日记、原话核对均走笔记/档案模式；新增 UI 使用中性灰「笔记模式 / Notes Mode」，不显示错误色。
- 不自动迁移、覆盖或重新序列化既有用户资产；可选 `.venv` 是开发者本机环境，不进入 Git 也不进入发布包清单。

## 1.3.4 — 基线

- 全局永续记忆目录、四层记忆（潜意识白板 / 情景 / 压缩习惯 / If-Then 本能）、Ebbinghaus 衰减、NREM/REM 梦、语感养成、生命日记、原话 FTS5 冷库、家底目录、上下文代谢、元认知进化、外部 agent 桥与 Tier 0/Tier 1 前缀缓存。
- 原始 14 套 smoke 测试与 v1.3.4 同步 API 作为 v2.0 的零破坏基线。
