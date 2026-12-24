# dsh-bionic-memory · 仿生永续记忆

挂在 DeepSeek Harness 上的 Cordis 插件：让模型在「永续记忆模式」里拥有连续时间感、会遗忘、会形成习惯、每天做梦、写日记，并能核对原话。

## 安装与启用

将本目录作为一个 bundle 安装，重启或热重载 DSH：

```text
plugin_manager install_bundle <本目录>
```

新建会话，在 Agent 选择器里选择 **「永续记忆模式」**。只有该模式会读写记忆；标准会话不注入上下文、不观察轨迹，工具与命令会被拒绝。

先调用一次诊断确认 composition 正常：

```json
{ "action": "preset_health" }
```

`composed: true` 且 `leakedServices: []` 即可用。

## 首次初始化（没有预设角色）

这个项目**不内置名字、性别、头像、关系或人格**。没有“小溯”这类默认角色，也没有预设的“她/他”身份。

第一次进入「永续记忆模式」并说话时，模型会通过 `<companion_setup>` 引导用户回答：

1. 你想给我起什么名字？
2. 你希望我怎么称呼你？
3. 你希望我们是什么关系、用什么方式相处？
4. （可选）要不要给我一张头像？

也可以直接说：

```text
初始化：你的名字叫「……」，叫我「……」，我们像……一样相处。
```

模型会调用 `initialize_companion` 写入 `config.json`。名字是必填项；用户暂时跳过时，它会保持中性称呼，不编造身份。

相关入口：

| 入口 | 用途 |
|---|---|
| `/init` | 查看初始化状态，或获取首次引导 |
| `initialize_companion` | 写入用户给出的名字、称呼、关系、语气与可选头像 |

初始化完成前：

- 显示已配置的头像（没有自定义时用中性占位图）；
- 不显示名字；
- 不使用任何预设角色；
- 系统只注入中性的 `<companion_setup>`。

初始化完成后才显示 `<companion_identity>` 和名字；头像从第一步起就可见。

## 全局记忆目录

所有工作区、所有模式会话共享：

```text
~/.dsh/bionic-soul/
├── cortex/memory_cortex.sqlite   左脑：SQLite（WAL）
├── cortex/neural_weights.pt      神经重排权重与自描述拓扑（首次训练/扩张后出现）
├── cortex/neural_snapshots/      可回滚的历史权重与拓扑快照
├── cortex/neural_replay.jsonl    Experience Replay 样本
├── cortex/neural_state.json      神经权重版本清单
├── cortex/intuition_weights.pt   全局潜意识直觉网络（64 维潜状态、感情/语感/本能头）
├── cortex/intuition_snapshots/   直觉权重回滚快照（独立于召回模型）
├── cortex/intuition_replay.jsonl 直觉 Experience Replay（最多 256 条）
├── cortex/intuition_state.json   直觉权重版本、潜状态与训练计数
├── soul/
│   ├── scratchpad.json           情绪 / 梦余韵 / 好奇心
│   ├── emergent_voice.json       语感与熟稔度
│   ├── procedural_skills.md      本能
│   ├── dreams/YYYY-MM-DD_#01.md  每场梦独立编号
│   ├── journal/                  300 字序言、活页、卷宗、冷封
│   ├── memory_catalog.md         一天一行家底目录
│   └── my_schedule.json          TA 自己的闹钟
├── cache_blocks/                 Tier 0 / Tier 1 物理前缀
├── orchestrator/                 外部 agent 注册表与简报
├── evolution_lab/                元认知遥测、提案、快照
├── assets/avatar.png             用户初始化后使用的头像
└── config.json                   名字、称呼、关系与头像配置
```

无需手动初始化目录：首次 boot 自动建目录、schema、中性占位头像和 Git 仓库。首次**角色**初始化由用户完成。

## 项目数据与本地数据是分开的

| 位置 | 内容 | 是否在项目仓库 |
|---|---|---|
| `dsh-bionic-memory/` | 代码、预设声明、默认资源、文档、测试 | 是 |
| `dsh-bionic-memory/samples/` | **虚构样例数据**，只供参考，不会被插件加载 | 是 |
| `~/.dsh/bionic-soul/` | 记忆库、日记、梦境、原话、config、头像 | 否 |
| `~/.dsh/sessions/` | 会话日志 | 否 |
| `dsh-bionic-memory/test/*` | 临时测试目录，运行后清理 | 否（临时） |

> `samples/` 全部是虚构样例；项目仓库不包含任何真实记忆、日记、头像或会话数据。

从 `1.3.1` 起，启动阶段对**已存在的本地数据只读**：

- 已有 `config.json` 不会被迁移或重写；
- 已有 Tier 0 不会被项目升级覆盖；
- 旧配置只在内存里按“未初始化”解释，文件保持原样；
- 只有缺失的新文件（例如首次安装的 `config.json`、中性占位头像）才会创建；
- 写入只发生在用户明确操作时：`initialize_companion`、`/avatar`、`/dream`，以及正常对话产生的增量记忆。

> 历史说明：`1.3.0` 安装时曾自动迁移过旧的 `config.json` 与 Tier 0；`1.3.1` 已移除这类启动写入。已发生的迁移不会自动回滚，需要恢复请明确确认。

开发或测试时请让 `dataDir` 指向临时目录，不要指向 `~/.dsh/bionic-soul`；仓库里的 `test/` 只使用临时目录。`samples/` 是虚构样例，插件不会扫描或加载它。

## 核心机制

- **双轨分工（v2.0）**：**笔记档案库**（SQLite + 文本档案 + 四层记忆）是唯一事实来源，不装 Python 也完整可用；**神经皮层**是可选本地增强，只负责召回重排、REM 碰撞/分支治理与潜意识直觉。神经服务未启用、未启动、超时或损坏时一律静默退回 **Notes Mode / 笔记模式**，不会阻断对话、做梦、记忆读写或覆盖旧资产。
- **左脑 SQLite**：`episodic_memories`（事实）、`agent_hypotheses`（推测池）、`compressed_schemas`、`memory_edges`；`verbatim_vault` 用 FTS5 永久保存原话。
- **四层记忆**：潜意识白板 → 情景记忆 → 压缩习惯 → If-Then 本能；按艾宾浩斯曲线从 raw → summary → impression 衰减。
- **情景只记对话**：只保存用户消息与最后一轮可见回复；思考过程、工具调用与工具结果不进入情景、原话冷库或语感训练。
- **事实与推测隔离**：默认召回只查 `user_stated`；AI 旧推测进 `agent_hypotheses`，只能按需查看。
- **严格 JSON 批处理**：NREM 折叠、降维、本能提炼、REM 梦境；解析失败自动走确定性兜底。
- **每日做梦**：`/dream` 可随时触发；同日多场梦写 `_#01`、`_#02`，不覆盖。
- **生命日记**：只有高情绪唤醒、关系/认知里程碑或主动执笔才写；Tier 1 只放 300 字序言，其余按需翻阅。
- **家底目录**：每天一行；漏梦的过去日会查原话冷库，补成 `[已聊/未眠补录]` 或 `[已聊/已眠补录]`，真空白才写 `[空白]`。
- **原话冷库**：衰减只从向量池移除 raw，原文永久留在 `verbatim_vault`；可按关键词 + 日期 + 前后轮数翻旧账。
- **再巩固**：被动召回不续命；只有本轮输出显式提到或工具调阅才强化，每轮最多 2 条、单条 24 小时内最多 1 次。
- **神经记忆（v2.0）**：可选本地 `neural-cortex` 对传统粗筛做轻量神经重排；Trunk 加最多 4 个可治理的微型专家分支（ExpandableMicroMoE）。`/dream` 会自动做 NREM 神经训练与质量验收（回放 Loss 恶化则回滚并隔离样本），再用隐空间碰撞素材驱动 REM 梦境；服务关闭/超时/报错时无感退回原流程。
- **神经直觉（v2.0 第三步）**：全局单一 64 维潜状态在轮次间经 GRU 演进；从真实下一轮用户反应学习带 mask 的 affect / voice 弱标签和本能反馈。冷启动不改写原上下文；训练后只在异步临时区加入最多 3 条自然语言软提示和 Top-K 本能焦点，并融合视觉心情。不重写 Tier 1、scratchpad 或用户资产。
- **语感养成**：语言镜像、传染词、熟稔度、睡眠期第一人称复盘；不注入例句。
- **自主脉搏**：TA 可给自己定 `silent_task` / `proactive_message` / `go_to_sleep` 闹钟；插件每 5 分钟检查，到点拉起自主回合。
- **专属形象**：初始化完成后，聊天里才显示用户设定的头像与名字；心情切换光效；头像可随时替换。
- **Tier 前缀缓存**：Tier 0 静态行为规则与 Tier 1 每日冻结区物理落盘，全天走 KV Cache。
- **元认知**：遥测、自调参、提示词进化、代码提案、Git 快照与回滚。
- **上下文代谢**：水位线、工具脱水、阶梯折叠、余温接力、未完成话题。
- **外部 agent 桥**：`orchestrator/agents.json` 注册任意 agent；ZCode / WorkBuddy 只是示例，不是固定项。

## 命令与工具

| 入口 | 用途 |
|---|---|
| `/memory` | 记忆概况；`/memory recall <关键词>` 检索 |
| `/dream` | 立刻 NREM + REM |
| `/forget <faded\|habits\|skills\|id>` | 遗忘；`/forget all confirm` 才清空全部 |
| `/init` | 查看身份初始化状态，或获取首次引导 |
| `/avatar [路径\|URL\|data:...]` | 查看或替换头像（初始化后显示） |
| `/voice status` | 熟稔度、语感与传染词 |
| `/evolve ...` | 元认知进化状态、触发、回滚、审批代码或神经分支提案；`/evolve rollback-neural` 回滚最近神经权重，`/evolve rollback-intuition` 回滚最近直觉权重，`/evolve clear-held [recall\|intuition\|all] [--release]` 删除或释放被隔离神经样本 |
| `/context ...` | 上下文水位、解钉、手动图钉 |
| `bionic_memory` | `status` 只读体感摘要（活跃 / 苏醒热身中 / 纯笔记模式，不含路径、端口、PID 或命令）；检索/手动记忆/做梦/遗忘/确认/梦境缓存 |
| `write_journal_entry` | 只记真正不想忘的瞬间，不写流水账 |
| `read_my_journal` | 按需翻阅日记与卷宗 |
| `dig_up_exact_words` | 从 `verbatim_vault` 精准翻旧账 |
| `check_my_hypotheses` | 查看自己过去的推测，不当事实 |
| `set_my_own_schedule` | 给自己定闹钟 |
| `initialize_companion` | 首次初始化 / 修改名字、称呼、关系、语气与头像 |
| `set_my_avatar` | 用户明确要求时更换头像/名字 |

仅「永续记忆模式」会话显示右下角「记忆」监视器（潜意识 / 情景 / 习惯 / 本能 / 梦境 / 图谱 / 上下文）；标准会话不渲染、不轮询，切换后立即与头像一起清理。顶部状态条显示神经皮层在线版本、冷启动或中性灰「笔记模式」；潜意识页展示基础/融合情绪、潜状态活跃度和直觉倾向；梦境页可折叠查看 Neural REM 碰撞对与 NREM 结果；图谱页包含 Micro-MoE 分支概览和 held/提案提示。

## 配置

主要配置在本地 `cordis.patch.yml` 的 `bionic-memory` 行：

| 字段 | 默认 | 说明 |
|---|---|---|
| `activation` | `preset` | `preset` 仅模式会话；`all` 全会话 |
| `presetId` | `bionic-memory` | 模式 preset id |
| `dataDir` | 空 | 默认全局 `~/.dsh/bionic-soul` |
| `dreamHour` | `4` | 每日做梦小时 |
| `llmEnabled` | `true` | 关闭后用本地兜底 |
| `contextCharBudget` | `3000` | 上下文 XML 字符预算 |
| `fadeThreshold` / `clearThreshold` | `0.3` / `0.7` | 记忆分辨率分界 |
| `voiceEngineEnabled` | `true` | 语感养成 |
| `metaEvolutionEnabled` | `true` | 元认知进化 |
| `contextMetabolismEnabled` | `true` | 上下文代谢 |
| `heartbeatEnabled` | `true` | 自主心跳 |
| `heartbeatTickMs` | `300000` | 5 分钟检查一次 |
| `neuralCortex` | 见下方 | 本地神经重排的启用、端点、超时与融合权重 |

完整字段见 `lib/config.js`。

`neuralCortex` 默认值：

```json
{
  "enabled": true,
  "endpoint": "http://127.0.0.1:18765",
  "autoStart": true,
  "autoKeepAlive": true,
  "maxRestartAttempts": 3,
  "autoMicroNap": true,
  "microNapIdleMinutes": 5,
  "idleConsolidateMinutes": 45,
  "idleConsolidateMinBatch": 6,
  "timeoutMs": 80,
  "blendWeight": 0.7,
  "trainTimeoutMs": 15000,
  "dreamTimeoutMs": 5000,
  "dreamOnTrain": true,
  "minTrainBatch": 1,
  "maxReplayLossRegression": 0.15,
  "remNoiseScale": 0.15,
  "remAlpha": 0.6,
  "remMaxPairs": 3,
  "remCandidateLimit": 100,
  "pruneIdleDays": 30,
  "pruneGateThreshold": 0.02,
  "intuitionEnabled": true,
  "intuitionTimeoutMs": 80,
  "intuitionBlendWeight": 0.5,
  "instinctTopK": 5,
  "intuitionMinTrainBatch": 2,
  "maxIntuitionLossRegression": 0.15,
  "sleepLatentDecay": 0.35,
  "sleepAfterglowWeight": 0.2
}
```

`timeoutMs` 是单次 `/rerank` 的总预算；连续失败 3 次后客户端静默熔断 30 秒。训练与 REM 碰撞使用独立的 `trainTimeoutMs` / `dreamTimeoutMs`，偶发超时不会把在线重排熔断器打开；连接拒绝仍可作为服务下线的共享信号。`weights_version === 0`（或只扩张未训练）时，服务端返回 `cold_start: true`，Node 侧把本次有效融合权重降为 0，保持原版排序但仍记录召回快照和正负训练样本；首次 `/train` 成功后（版本 >= 1）才按 `blendWeight` 融合。

## 自主神经托管与微睡眠（v2.0.1）

Host 插件启动及进入永续记忆模式时会在后台调用共享的 `NeuralSupervisor.ensureRunning()`。并发触发共享同一个 `startPromise`，不会竞态启动两个进程；`/health` 已在线时标记为 `external` 并复用，不接管外部 PID。离线时通过 `python -c "import sys; print(sys.executable)"` 解析并缓存真实解释器路径（不把 `py.exe` 当作目标进程），再以 detached、隐藏窗口方式启动；PID 文件带本实例随机 owner token，`dispose()` 只终止 token 与 PID 均匹配的托管进程，外部服务始终不被杀。设置 `BIONIC_NO_AUTO_START=1` 可完全关闭 Host 自启。

如果本机没有 Python、Python 版本低于 3.10 或缺少 `torch/fastapi/uvicorn`，只探测并记录一次，状态固定为 `env_unavailable` 并静默进入「笔记模式」，随后心跳不再重试或刷日志。处于 `managed` 且开启 `autoKeepAlive` 时，5 分钟心跳检测到子进程意外退出会按指数退避重启；最多 `maxRestartAttempts` 次，耗尽后 `mode:"stopped"` 并降级为笔记模式。`external` 不会被自动重启或杀死。`GET /state` 的 `neural_cortex.supervisor` 暴露 `mode`（`managed/external/disabled/env_unavailable/stopped`）、`restarts`、尝试次数、owned PID、下次重试时间等；引擎自身仍不会 `init()` 自动拉起服务。

同一个 5 分钟心跳在无活跃 turn、无梦境、无其它微睡眠时调用 `engine.runMicroNap()`：仍处在冷启动的模块在空闲 `microNapIdleMinutes` 且召回/直觉分别达到各自 `minTrainBatch` 后只巩固 cold 模块；两模块皆热后，空闲 `idleConsolidateMinutes` 且任一 pending 达 `idleConsolidateMinBatch` 时做日常巩固。它只调用现有神经 NREM 质量闸（含 replay 回归自动回滚与 held 样本隔离），**不调用主模型、不写梦境/日记、不发主动消息**；结果写入 `telemetry.json` 的 `neural.micro_naps`（`source:"micro_nap"`）和 `neural_cortex.last_micro_nap`，冷启动解除后的下一轮自动按 `blendWeight` 生效。微睡眠与 `/dream` 共享内存互斥锁，绝不允许并发 `/train`。

`bionic_memory { action: "status" }` 已改为只读语义体感：只返回 `state`（`活跃 / 苏醒热身中 / 纯笔记模式`）、自然语言 `summary`、召回与直觉状态、直觉倾向与分支数、当前情绪、梦境余韵与待沉淀片段概数；不返回构建号、后端、数据目录、统计对象或路径。旧 v2.0.0 用户无需重建 Tier 0：磁盘文件绝不覆盖，`renderEphemeral`/`renderEphemeralWithNeural` 统一附带 2 行、连同 XML 标签不超过 120 字的 `<autonomic_boundary>` 提醒；新初始化目录的 `prompt-template.md` 另有更完整的「自主神经边界」章节，切断翻源码/查进程的反射。

## 神经伴生服务与睡眠巩固（v2.0）

`neural-cortex/` 是可选增强组件：CPU 上的 **ExpandableMicroMoE** 由 `392→128→32→1` 主干和最多 4 个 `392→16→1` 微型专家分支组成，分支存在时由 392 维输入经单层 linear + softmax gate 加权汇总 logit。0 分支时完全绕过 gate，开销与单 MLP 一致。每个 checkpoint 自带 `arch` 拓扑元数据，支持不同分支数量之间的回滚。所有权重、快照、回放与训练缓冲只存在于 cortex 运行时目录，不写入项目仓库。

```powershell
# 首次安装（Windows；macOS/Linux 与 API 详情见 [neural-cortex/README.md](neural-cortex/README.md)）
py -3 -m venv neural-cortex\.venv
neural-cortex\.venv\Scripts\python.exe -m pip install -r neural-cortex\requirements.txt

# 一站式自检、后台启动、状态与停止（Node.js，零新增 npm 依赖）
npm run cortex:doctor
npm run cortex:start
npm run cortex:status
npm run cortex:stop
```

`scripts/neural-cortex.mjs` 会自动探测 `BIONIC_PYTHON` → 仓库本地 `.venv` → 系统 Python（Windows 兜底 `py -3`），支持 `--cortex-dir`、`--host`、`--port`、`--python` 与 `--json`；也可以直接运行 `node scripts/neural-cortex.mjs <start|stop|status|doctor>`。默认读取 `<dataDir>/config.json` 中可选的 `neuralCortex.endpoint` 端口，否则为 `18765`。`start` 在后台分离启动 `server.py`，把 PID 与日志只写到 `<cortex-dir>/neural-cortex.pid` 与 `<cortex-dir>/neural-cortex.log`，并用带 `neural-cortex` 指纹（`ok`、`feature_dim`、`intuition`）的 `/health` 轮询就绪；如果端口被无关服务占用，不会误判为启动成功，也不会杀无关进程。`stop` 清理陈旧 PID、停止自己的进程。`doctor` 严格只读：不改目录、不建 SQLite、不触发迁移，只报告 Python/依赖/端口/文件完整性与 pending、held 样本数量。

运行日志/快照不会进入仓库；`start` 生成的 `__pycache__` 也通过 `PYTHONDONTWRITEBYTECODE=1` 与 `-B` 避免写入。macOS/Linux 使用 `neural-cortex/.venv/bin/python`。

服务提供 `GET /health`、`POST /rerank`、`POST /train`、`POST /rem-dream`、`POST /expand`、`POST /prune`、`POST /rollback`。`/expand` 用零初始化输出层和近乎关闭的 gate 增加分支，扩张前后输出差异 `< 1e-3`；单分支 6,305 参数，硬上限 `max_branches=4`。`/prune` 按 `branch_id` 删除分支并保存跨结构快照。`/train` 返回 `total_training_samples`、`replay_loss`、`replay_loss_before` 与 `expansion_suggested`；`/dream` 路径始终传 `allow_auto_expand:false`。

`/dream` 现在按“神经 NREM 巩固 → REM 隐空间碰撞 → 原有文本 NREM/REM（批处理或两阶段）”执行。训练前记录 `weights_version`，训练后若 `replay_loss_after - replay_loss_before > maxReplayLossRegression`，立即 `/rollback` 并恢复训练前的 replay 快照；该批样本保持 `consumed_at=0` 但写入 `held_at/held_reason`，后续睡眠不再自动重训，供人工复核。普通失败、超时和不足 `minTrainBatch` 都保留为待训练。首次成功训练结束冷启动。神经碰撞只使用 192 维记忆向量切片计算原始相似度，结果作为 REM 素材注入两条梦境生成路径；`dreams.neural_rem` 与梦境 Markdown front matter 会追加轻量元数据，历史梦境文件格式不变。

每场梦后，神经巩固记录会以原有 `telemetry.json` 的 `neural.last / neural.history` 保存。若返回 `expansion_suggested` 或某分支 `avg_gate_weight < pruneGateThreshold` 且静默超过 `pruneIdleDays`，只生成 `neural_branch_expand` / `neural_branch_prune` 待审提案（存于 `evolution_lab/proposals/`，同类未决提案去重）。`/evolve status` 会显示神经状态与待审提案；`/evolve approve <id>` 经 `/expand` 或 `/prune` 显式执行，前后健康快照与旧权重快照写入提案 manifest，并记入独立的 `meta-evolution.json.neural_history`。执行异常会尝试自动回滚；`/evolve rollback-neural` 可手动调用 `/rollback` 并把闭环记入 `neural_history`，不改变原有 `/evolve rollback` 对代码/参数进化的语义。**不会自动扩张或剪枝分支。** 完整协议与示例见 [neural-cortex/README.md](neural-cortex/README.md)。

已确认的 v1.3.4 同步 API（`recall`、`renderContext`、`renderEphemeral`）保持不变；真实对话注入、`/memory recall` 和 `bionic_memory` 的 `recall` 动作改走异步神经路径。监视器状态接口 `GET /dsh-bionic-memory/state` 的 `neural_cortex` 字段会显示 `online / degraded / circuit_open / disabled`。

### 神经直觉与语感（v2.0 第三步）

每条真实对话在异步读取路径上构造固定 216 维输入：前 192 维是当前输入的词哈希向量，后 24 维是主脑心情、当前情绪、问句/感叹密度、纠偏/赞扬、熟稔度、上下文代谢水位、今日轮次、回复间隔、时段、语感统计、已习得用词镜像与好奇心钩子。`subconscious_intuition` 是唯一全局实例：`216 → Linear(64) → tanh → GRUCell(64)` 的状态 `h` 随每次在线 `step` 推进，`h` 持久化在 `intuition_state.json`。`affect_head` 输出 `valence`（tanh，范围 `-1..1`）和 `arousal / curiosity / sleepiness`（sigmoid）；`voice_head` 输出 `directness / warmth / playfulness / mirroring`（sigmoid）。所有输出都经过校验和裁剪再融合。权重回滚保留当前`h`；未来若结构维度变化则潜状态归零，但回滚不会重写当前 64 维 `h`。

模型还通过 `instinct_proj(192→32)+instinct_fuse` 为候选本能逐条打分。学习信号完全来自**下一轮真实用户反应**：`neural_intuition_buffer`（SQLite 表，JSON 模式下同语义数组）保存上一轮特征、仅在观察到的维度上出现的 targets / target_weights、head weights 和该轮实际注入的本能 ID+特征。缺失维度保持 mask，不补 0。为避免弱标签只向正向坍缩，简短确认/指令且无追问时 `curiosity≈0.15`，非深夜/无疲惫词/快速回复时 `sleepiness≈0.1`，纠偏/严肃求助/明显负向时 `playfulness≈0.1`；这些低锚点用较小的逐维权重参与训练。真正模糊的轮次仍不标。`/dream` 的 NREM 阶段在等待样本达到 `intuitionMinTrainBatch` 后单独调用 `/intuition/train`（带 replay、时间顺序 BPTT 与全量 masked loss）；若 `replay_loss_after - replay_loss_before > maxIntuitionLossRegression`，立即 `/intuition/rollback`，该批样本 `held_at>0` 且 `held_reason="intuition_replay_regression"`，不随下一次睡眠重试。普通服务失败、超时、样本不足只保留待训练，不隔离。权重、快照、回放全部位于 cortex 目录，不写入仓库。

冷启动或服务不可用时，动态提示、Top-K 重排和融合心情都为 0，异步上下文与 v1.3.4 原版一致。训练后，`intuitionBlendWeight` 只调制由 scratchpad 派生给上下文的显示心情和 `visual.js` 读取的 `neural_cortex.intuition.effective_mood`；**不写回 `scratchpad.json`**，所以不会破坏 Tier 1 前缀缓存。异步临时区会增加最多 3 行 `<neural_intuition_hint>`（自然语言软提示，不含原始分数）和按神经分数排序的 `<neural_instincts>` 紧凑焦点。焦点最多 `instinctTopK` 条（另有 `maxSkills` 上限）；`procedural_skills.md` 中带 `[核心]`/`[置顶]` 标题标记或 `- 核心：是` / `- 置顶：是` 的条目一定保留，镜像重写时这些标记会保留。Tier 1 中由 `compileDailyFrozenMemory` 生成的完整 `procedural_skills` 基线保持不动，动态区只放短标题，不重复完整规则。

睡眠时 `/intuition/sleep` 先把全局潜状态乘 `sleepLatentDecay`；只有非冷启动且存在梦境余韵向量时才加 `sleepAfterglowWeight * tanh(input_proj([afterglow_vec192, 0×24]))`，复用主输入投影，没有单独的未训练投影层。冷启动只衰减，返回 `rem_afterglow_used:false`。步进超时与 `/rerank` 使用各自的独立预算和状态；直觉超时/失败只记录在 `last_intuition_*`，绝不打开或重置召回熔断器。`/evolve status`、`GET /state` 的 `neural_cortex.intuition` 与 `telemetry.json.neural.intuition` 可观察版本、冷启动、最近 step/dream、待训练数和融合心情；`/evolve rollback-intuition` 的回滚记录与召回历史同存于 `meta-evolution.json.neural_history`，`module:"intuition"`，不影响召回权重、快照、replay 或版本。

### 隔离样本运维与状态输出

被质量闸拒绝的召回/直觉样本保留 `consumed_at=0` 并写入 `held_at`、`held_reason`，默认不再进入自动训练。`/evolve status` 会显示「隔离神经样本：召回 N 条 · 直觉 N 条」，数量非零时提示处理命令；`GET /state` 的 `neural_cortex.held_recall_samples` / `held_intuition_samples` 同步暴露计数。`/evolve clear-held --release`（范围可为 `recall` / `intuition` / `all`）把 `held_at` 与 `held_reason` 清零、让样本回到待训练队列，下一次 `/dream` 重试；不带 `--release` 则永久删除对应隔离样本。`/init` 追加神经皮层在线/冷启动/笔记模式概览；`/memory` 追加当前召回模式（例如「神经融合生效中，权重 0.7」或「冷启动/降级，使用传统召回」）。

### 从 v1.3.4 / v2.0.0 无损升级到 2.0.1

1. 先备份默认目录（可选但推荐）；直接用新版 bundle 覆盖代码后重启/重载，不需要删数据目录。
2. v1.3.4 的 `config.json`（即使没有 `neuralCortex`）、`procedural_skills.md`、`emergent_voice.json`、`scratchpad.json` 与旧梦境 Markdown **启动前后字节不变**；boot 只读，不会重写、迁移或重新序列化已有用户资产。
3. 首次打开 SQLite 才会幂等创建 `neural_training_buffer` / `neural_intuition_buffer`，并给 `dreams` 补 `neural_rem` 列（默认空）；旧情景、`verbatim_vault`（FTS5）与旧梦境原文完整保留。
4. **不安装 Python、没有 `.venv`、或没有启动神经服务都完全可用**：所有记忆/梦境/命令走纯笔记档案路径，UI 顶部显示中性灰「笔记模式 / Notes Mode」，不会报红；缺失环境只探测一次并静默 `env_unavailable`。安装依赖后 Host 会自动静默拉起（`BIONIC_NO_AUTO_START=1` 可关闭），也可用 `npm run cortex:doctor` / `cortex:start` 手动诊断或预启动。
5. 原 v1.3.4 同步 API（`recall`、`renderContext`、`renderEphemeral`）与旧测试断言保持兼容；新逻辑仅通过显式异步路径、可选服务与独立遥测接入。

`config.json` 同时保存用户亲自设定的身份：

```json
{
  "initialized": false,
  "name": "",
  "user_name": "",
  "relationship": "",
  "tone": "",
  "avatar": "assets/avatar.png",
  "moods": {
    "happy": "assets/avatar_happy.png",
    "sleepy": "assets/avatar_sleepy.png",
    "curious": "assets/avatar_curious.png"
  }
}
```

初始化后 `initialized` 变为 `true`，并填入用户给出的 `name` / `user_name` / `relationship` / `tone`。没有初始化的旧配置只会被按“未初始化”读取，不会被改写；旧默认名“小溯”不会恢复。

`avatar` 支持本地路径、URL、Base64。可选心情图不存在时只切换头像外圈光效。

## 测试

```bash
node test/smoke.mjs
node test/batch-smoke.mjs
node test/mechanisms-smoke.mjs
node test/fallibility-smoke.mjs
node test/meta-evolver-smoke.mjs
node test/context-metabolism-smoke.mjs
node test/cache-prefix-smoke.mjs
node test/voice-engine-smoke.mjs
node test/bridge-smoke.mjs
node test/journal-smoke.mjs
node test/vault-catalog-smoke.mjs
node test/visual-smoke.mjs
node test/dialogue-smoke.mjs
node test/client-smoke.mjs
node test/neural-fallback-smoke.mjs
node test/neural-cortex-smoke.mjs
node test/neural-dream-smoke.mjs
node test/neural-governance-smoke.mjs
node test/neural-intuition-smoke.mjs
node test/v1-upgrade-smoke.mjs
node test/neural-ops-smoke.mjs
node test/neural-autonomic-smoke.mjs

# 神经伴生服务自身单测（需先安装 neural-cortex 依赖）
neural-cortex\.venv\Scripts\python.exe -m unittest discover -s neural-cortex\tests -p "test_*.py" -v
```

测试只使用临时目录，结束后自动清理。

## 已知边界

- 初始化前只显示头像、不显示名字；这是有意的，避免把默认角色当成用户设定。
- 旧版本配置里未初始化的“小溯”只会按未初始化读取，文件不会被启动过程改写。
- Client 插件更新后需要刷新页面；Host 注入、工具、命令不受影响。
- 记忆写入在 `turn/end` 后约 0.9 秒异步入库；进程强杀可能丢最后一轮。
- 中文检索是字符 bigram + 关键词的轻量近似，不是神经网络 embedding。
- 主动消息的内部唤醒载体仍存在 session log 中，但 Web 对话 UI 会隐藏；模型输入必须非空。
- 当前 profile 里没有 `dsh-agent-orchestrator` 源码；`~/.dsh/bionic-soul/orchestrator/` 下的注册表与简报是双方约定好的接入点。

## 版本

当前包版本为 `2.0.1`。在 v2.0.0 神经记忆三步与第四步收官之上，v2.0.1 把神经皮层升级为 Host 全自动托管的自主神经：静默拉起、单飞防重、心跳保活退避、外部服务无所有权复用、空闲微睡眠 NREM 破冰、缺失环境一次降级、Tier 0 存量运行时边界注入，以及 `bionic_memory status` 的脱敏体感摘要。变更摘要见 [CHANGELOG.md](CHANGELOG.md)，专项协议与 API 见 [neural-cortex/README.md](neural-cortex/README.md)。
