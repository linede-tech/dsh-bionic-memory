# Changelog

## 2.0.1 — 2026-12-24

### 自主神经托管

- **Host 自动静默拉起**：新增共享 `lib/neural-supervisor.js`；CLI 与 Host 复用同一套异步 Python 探测、cortex/端口解析、指纹健康检查、PID/owner-token 与启停逻辑。Host 启动/进入永续模式时非阻塞 `ensureRunning()`，同飞合并；`engine.init()` 不启动子进程，`BIONIC_NO_AUTO_START=1` 可关闭。
- **所有权与保活**：已在线服务标记 `external`，退出不杀；仅终止本实例 `managed` 的 owned PID。`dispose`/进程退出兜底只清理自己的 PID 文件。Python 经 `sys.executable` 解析并缓存为直接解释器路径，后续 `spawn` 不再使用 `py.exe` 包装器。
- **环境缺失一次降级**：Python/依赖缺失只探测记录一次，固定 `env_unavailable` 并静默笔记模式；心跳不重试、不刷日志。managed 意外退出按指数退避重启，最多 `maxRestartAttempts` 次，耗尽后 `stopped` 笔记模式。
- **状态投影**：`engine.state().neural_cortex.supervisor` 暴露 `mode`、`restarts`、重启尝试、owned PID 与下次重试时间。

### 心跳微睡眠

- **`engine.runMicroNap()`**：在现有 5 分钟 `startHeartbeat` 空闲时运行。cold 模块达 `microNapIdleMinutes` 与各自 `minTrainBatch` 时快速破冰；皆热后按 `idleConsolidateMinutes` / `idleConsolidateMinBatch` 做日常巩固。
- **与 `/dream` 共享互斥锁**：检测活跃对话 turn、dreaming 与微睡眠在途状态，禁止并发 `/train`。
- **轻量无梦**：只复用神经 NREM 质量闸、自动回滚与 held 隔离；不调用主模型、不写梦境/日记/主动消息。结果写 `telemetry.json.neural.micro_naps`（`source:"micro_nap"`）与 `neural_cortex.last_micro_nap`；下一轮自然按 blendWeight 生效。

### 认知边界与体感状态

- 新初始化 Tier 0 模板增加「自主神经边界」；存量 Tier 0 文件绝不改写，改为 `renderEphemeral`/`renderEphemeralWithNeural` 注入 2 行压缩边界（含标签总长 ≤120 字）。
- `bionic_memory { action: "status" }` 改为只读、去工程化的第一人称体感摘要：活跃 / 苏醒热身中 / 纯笔记模式、记忆与直觉状态、倾向与分支数、情绪、梦境余韵、待沉淀片段概数；严格不返回路径、端口、PID、脚本名、命令或旧工程字段。
- `neuralCortex` 新增 `autoStart`、`autoKeepAlive`、`maxRestartAttempts`、`autoMicroNap`、`microNapIdleMinutes`、`idleConsolidateMinutes`、`idleConsolidateMinBatch` 及有界归一化。新增 `test/neural-autonomic-smoke.mjs`；模型算法与权重格式不变。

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
