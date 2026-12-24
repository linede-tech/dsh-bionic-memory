# dsh-bionic-memory · 仿生永续记忆

挂在 DeepSeek Harness 上的 Cordis 插件。在「永续记忆模式」里，模型拥有连续时间感，会遗忘、形成习惯、做梦、写日记，也能核对原话。

## 系统总览

```mermaid
flowchart TB
    subgraph HOST["1. 宿主自主托管与认知边界"]
        SUP["NeuralSupervisor<br/>静默单飞拉起 · 心跳退避保活<br/>无 Python 自动降级纯笔记模式"]
        BND["认知边界与脱敏体感<br/>Tier 0 约束 + autonomic_boundary<br/>bionic_memory status 纯语义摘要"]
    end

    subgraph ONLINE["2. 白天：在线双轨推理（单轮超时 ≤ 80ms）"]
        IN["用户输入<br/>192 维向量 + 情绪提取"]
        COARSE["SQLite 基准粗筛 Top-30<br/>构建 392 维候选特征"]
        MOE["召回神经重排 POST /rerank<br/>ExpandableMicroMoE（主干 + ≤4 分支）"]
        BLEND["双轨融合 Top-K（默认权重 0.7）<br/>冷启动 v0 / 降级自动归 0"]
        INTU["直觉潜状态 POST /intuition/step<br/>216 维输入 → 64 维 GRU 全局状态 h_t"]
        EXPR["直觉表达与心情联动<br/>派生心情 · ≤3 行软提示 · Top-K 焦点本能"]
        LLM["主模型可见回复<br/>仅保留可见对话，过滤工具中间态"]
    end

    subgraph SAMPLE["3. 回合结算：免标注隐式反馈"]
        REC["再巩固正负采样<br/>显式使用=1 / 同批未用非冷却=0<br/>→ neural_training_buffer"]
        WEAK["下一轮弱监督采样<br/>情绪 / 纠偏 / 镜像 / 本能体现（含 Mask）<br/>→ neural_intuition_buffer"]
    end

    subgraph OFFLINE["4. 空闲与夜间：睡眠巩固、造梦与治理"]
        SCHED{"互斥调度锁<br/>空闲心跳 vs /dream"}
        NAP["后台微睡眠 runMicroNap<br/>冷启动空闲 5m / 日常 45m<br/>静默破冰 · 不写梦境不调主模型"]
        NREM["NREM 增量训练<br/>POST /train & /intuition/train<br/>混合有界 Replay（超时 15s）"]
        GATE{"质量验收闸门<br/>回放 Loss 恶化 ≤ 0.15？"}
        ROLL["自动回滚权重 + Replay<br/>异常样本标 held_at 隔离"]
        REM["REM 隐空间碰撞 POST /rem-dream<br/>32 维加噪插值 · 惩罚高原始余弦<br/>生成跨时空梦境"]
        SLEEP["睡眠衰减与梦余韵<br/>POST /intuition/sleep<br/>h_t 衰减 0.35 + 复用投影注入余韵"]
        GOV["分支进化治理 evolution_lab<br/>expand / prune 提案 → /evolve approve<br/>独立回滚 & clear-held"]
    end

    subgraph STORE["5. 双轨持久化底座（启动只读）"]
        WT[("本地神经权重仓 cortex/<br/>neural_weights.pt / intuition_weights.pt<br/>独立快照 · Replay · intuition_state.json")]
        ARC[("精确档案与可读笔记<br/>SQLite + FTS5 原话库 / 日记 / 梦境<br/>scratchpad / voice / skills / config")]
    end

    %% 托管与在线推理
    SUP -.->|"托管 / 保活"| MOE
    SUP -.->|"托管 / 保活"| INTU
    IN --> COARSE
    IN --> INTU
    COARSE -->|"Top-30 + 392 维"| MOE
    COARSE -->|"传统基准分"| BLEND
    MOE -.->|"神经分（降级旁路）"| BLEND
    INTU -.->|"v≥1 生效"| EXPR
    BLEND --> LLM
    EXPR --> LLM
    BND --> LLM
    ARC <-->|"按需核查原话 / 日记"| LLM

    %% 回合隐式采样
    LLM --> REC
    LLM --> WEAK
    REC --> SCHED
    WEAK --> SCHED

    %% 离线巩固、造梦与治理
    SCHED -->|"空闲心跳"| NAP
    NAP --> NREM
    SCHED -->|"/dream"| NREM
    NREM --> GATE
    GATE -->|"否：回归超限"| ROLL
    ROLL --> WT
    GATE -->|"是：消费样本 / 破冰"| WT
    GATE -->|"瓶颈 / 静默信号"| GOV
    GOV -->|"审批生效"| WT
    GATE -->|"/dream 路径（v≥1）"| REM
    REM -->|"写入含 neural_rem 梦境"| ARC
    REM -->|"余韵向量"| SLEEP
    SLEEP -->|"更新 h_t 衔接次日"| INTU

    classDef host fill:#EEF2FF,stroke:#4F46E5,color:#1E1B4B
    classDef online fill:#ECFDF5,stroke:#059669,color:#064E3B
    classDef sample fill:#FFFBEB,stroke:#D97706,color:#78350F
    classDef offline fill:#F5F3FF,stroke:#7C3AED,color:#2E1065
    classDef store fill:#F3F4F6,stroke:#4B5563,color:#111827
    classDef warn fill:#FEF2F2,stroke:#DC2626,color:#7F1D1D

    class SUP,BND host
    class IN,COARSE,MOE,BLEND,INTU,EXPR,LLM online
    class REC,WEAK sample
    class SCHED,NAP,NREM,GATE,REM,SLEEP,GOV offline
    class ROLL warn
    class WT,ARC store
```

## 快速开始

将本目录作为 bundle 安装，然后重启或热重载 DSH：

```text
plugin_manager install_bundle <本目录>
```

新建会话并选择 **「永续记忆模式」**。默认为 `activation: "preset"`：只有该模式会注入上下文、观察轨迹并使用记忆工具；标准会话不受影响。

在模式会话中确认 composition 正常，需要 `composed: true` 且 `leakedServices: []`：

```json
{ "action": "preset_health" }
```

### 首次初始化

**不内置名字、性别、关系、人格或默认角色。** 首次进入模式后，模型会通过 `<companion_setup>` 引导你设定名字、称呼、关系与可选头像。也可以直接说：

```text
初始化：你的名字叫「……」，叫我「……」，我们像……一样相处。
```

初始化会调用 `initialize_companion` 写入 `config.json`；名字必填，其余可跳过。相关入口：`/init`、`initialize_companion`、`/avatar`、`set_my_avatar`。

## 主要特性

- **四层记忆**：潜意识白板 → 情景记忆 → 压缩习惯 → If-Then 本能；按艾宾浩斯曲线从原文衰减为摘要、印象。
- **原话与推测**：`verbatim_vault`（FTS5）永久保留原话，可按关键词、日期与上下文轮次翻旧账；推测进入独立假设池，不混入事实召回。
- **NREM / REM 与生命日记**：`/dream` 做记忆折叠、习惯与本能提取、梦境生成，并维护按需翻阅的生命日记与家底目录。
- **神经皮层（可选增强）**：本地 `neural-cortex` 提供神经召回重排、REM 隐空间碰撞、分支治理与 64 维潜状态直觉。不可用、未训练或超时时静默使用笔记模式。
- **自主神经托管（v2.0.1）**：Host 自动后台拉起、单飞防重、心跳保活与退避重启；只管理自己拥有的进程，外部服务不被终止。空闲心跳可执行 `runMicroNap()`，自动破冰或巩固神经权重，不调用主模型、不写梦境或日记。
- **语感、元认知与上下文代谢**：从对话里长出的语感与情绪底色；可观测、可回滚的元认知进化；水位线压缩、工具脱水、会话折叠与未完成话题接力。
- **自主脉搏与社交**：模型可给自己设 `silent_task` / `proactive_message` / `go_to_sleep` 闹钟；支持外部 agent 注册与简报。
- **轻量监视器**：仅模式会话显示；含神经状态条、情绪与直觉倾向、Neural REM 折叠明细、图谱分支概览，切换会话即清理。

## 数据位置

所有工作区共享 `~/.dsh/bionic-soul/`，与代码仓库分离：

```text
~/.dsh/bionic-soul/
├── cortex/        memory_cortex.sqlite、神经权重/快照/replay/状态、运行 PID 与日志
├── soul/          scratchpad、emergent_voice、procedural_skills、dreams/、journal/、memory_catalog
├── cache_blocks/  Tier 0 / Tier 1 前缀
├── evolution_lab/ 元认知遥测、提案与快照
├── orchestrator/  外部 agent 注册与简报
├── assets/        头像
└── config.json    身份与头像配置
```

- 启动阶段对已有用户数据**只读**：不迁移、不覆盖 `config.json`、旧 Tier 0 或旧梦境文件；仅在缺失时创建新文件，并幂等补齐 SQLite 新表/列。
- 旧版 Tier 0 无需重做；运行时会在上下文附加简短「自主神经边界」，提醒模型不要翻源码、查进程或执行启停命令。新初始化用户的静态模板还包含完整规则。
- 仓库里的 [samples/](samples/README.md) 全部是虚构样例，不会被加载；真实记忆、日记、头像与会话日志不在仓库中。

## 神经皮层

`neural-cortex/` 是纯本机、可选安装的 Python 伴生服务。权重、训练、回滚快照和 replay 全部放在 `~/.dsh/bionic-soul/cortex/`，不进入仓库。安装后可让 Host 自动托管；只有需要手动诊断时才用 `npm run cortex:*`。

**Windows：**

```powershell
py -3 -m venv neural-cortex\.venv
neural-cortex\.venv\Scripts\python.exe -m pip install -r neural-cortex\requirements.txt
npm run cortex:doctor
```

macOS / Linux 把 Python 换成 `neural-cortex/.venv/bin/python`。安装依赖并重载插件后，Host 启动或进入模式时会自动拉起服务并保活；设置 `BIONIC_NO_AUTO_START=1` 可关闭自启。

- 没有 Python、版本过旧或缺少依赖时只探测一次并静默进入「笔记模式 / Notes Mode」，不阻塞对话与梦境。
- 手动运维：`npm run cortex:doctor | cortex:start | cortex:stop | cortex:status`。`doctor` 严格只读；`start/status` 会校验 `/health` 的 neural-cortex 指纹。
- 神经重排、NREM 质量闸、回滚/held 样本、直觉模型、HTTP API 与测试说明见 [neural-cortex/README.md](neural-cortex/README.md)。

## 命令与工具

| 入口 | 用途 |
|---|---|
| `/memory`、`/dream` | 记忆概况（`recall <关键词>`）；立刻做梦与巩固 |
| `/forget <faded\|habits\|skills\|id>` | 遗忘；`all confirm` 才清空全部 |
| `/evolve ...` | 进化状态、回滚、神经分支提案审批；`clear-held [recall\|intuition\|all] [--release]` 清理隔离样本 |
| `/init`、`/avatar`、`/voice status` | 身份初始化、头像、语感状态 |
| `/context ...` | 上下文水位、解钉、图钉 |
| `bionic_memory` | `status` 只读体感摘要；检索、手动记忆、做梦、遗忘、确认、梦境缓存 |
| `write_journal_entry` / `read_my_journal` | 真正难忘时写一行；按需翻阅日记与卷宗 |
| `dig_up_exact_words` / `check_my_hypotheses` | 原话核对；查看过去推测（不当事实） |
| `set_my_own_schedule` / `initialize_companion` / `set_my_avatar` | 自己的闹钟、首次初始化、改名或换头像 |

`bionic_memory` 的 `status` 只返回第一人称的体感摘要（`活跃 / 苏醒热身中 / 纯笔记模式`、状态、倾向、情绪、梦境余韵等），不暴露路径、端口、PID 或命令。

## 配置

配置位于 `cordis.patch.yml` 的 `bionic-memory` 行；完整字段与默认值见 [config.js](lib/config.js)。

- 常用顶层字段：`activation`、`presetId`、`dataDir`、`heartbeatEnabled`、`heartbeatTickMs`、`llmEnabled`、`contextCharBudget`。
- `neuralCortex.enabled` 控制神经增强。v2.0.1 默认开启 `autoStart`、`autoKeepAlive`、`autoMicroNap`（5 分钟空闲破冰，45 分钟空闲日常巩固），`maxRestartAttempts` 默认为 3；相关超时、融合权重、回放质量闸与直觉参数都可在这里调整。
- 关闭 Host 自启：设置环境变量 `BIONIC_NO_AUTO_START=1`。自动探测的 Python 路径可用 `BIONIC_PYTHON` 覆盖。

## 测试

Node smoke 共 22 套，全部只用临时目录并自行清理；Python 单测为可选神经服务的独立测试。

```powershell
Get-ChildItem test -Filter '*smoke.mjs' | ForEach-Object { node $_.FullName; if ($LASTEXITCODE) { break } }
neural-cortex\.venv\Scripts\python.exe -B -m unittest discover -s neural-cortex\tests -p "test_*.py"
```

## 文档

- [initialization](docs/INITIALIZATION.md)：全局目录、身份初始化与无损升级
- [neural-cortex](neural-cortex/README.md)：神经服务、API、训练与治理
- [CHANGELOG](CHANGELOG.md)：版本变更
- [samples](samples/README.md)：虚构样例数据

## 已知边界

- Client 更新后需刷新页面；Host 注入、工具、命令不受影响。
- 对话写入在 `turn/end` 后约 0.9 秒异步入库，进程被强杀可能丢失最后一轮。
- 中文检索是字符 bigram + 关键词轻量近似，不是神经网络 embedding。
- 主动消息的唤醒载体留在 session log，但 Web 对话 UI 会隐藏它。

## 版本

当前为 **v2.0.1**。v2.0 完成神经召回、REM 分支治理与直觉闭环；v2.0.1 将神经皮层升级为 Host 自动托管：静默拉起与心跳保活、单飞防重、安全退出、环境缺失一次降级、空闲微睡眠、Tier 0 存量边界与脱敏体感 `status`。详见 [CHANGELOG.md](CHANGELOG.md)。
