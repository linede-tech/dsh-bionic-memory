# Neural Cortex Sidecar

`dsh-bionic-memory` 2.0.1 的可选本地神经召回、神经直觉与睡眠巩固伴生服务。它不保存档案；SQLite 与文件系统仍是记忆的唯一事实来源。这个服务对传统粗排结果做轻量神经重排，接收来自再巩固的增量训练样本，在 `/dream` 期间执行 NREM 训练与 REM 隐空间碰撞，并用独立的 64 维全局潜状态提供感情/语感直觉和本能打分。

模型是可自扩张的微型 MoE（**ExpandableMicroMoE**）：一个轻量主干，加上最多 4 个按需生长、可剪枝的微型专家分支。它不依赖重型大模型，权重、回滚快照与回放样本只存在于运行时 cortex 目录。

## 依赖与安装

需要 Python 3.10+（当前验证环境为 3.11）和 CPU PyTorch；不要求 GPU。

在仓库根目录执行：

**Windows PowerShell**

```powershell
py -3 -m venv neural-cortex\.venv
neural-cortex\.venv\Scripts\python.exe -m pip install -r neural-cortex\requirements.txt
```

**macOS / Linux**

```bash
python3 -m venv neural-cortex/.venv
neural-cortex/.venv/bin/python -m pip install -r neural-cortex/requirements.txt
```

`requirements.txt` 包含运行时依赖 `fastapi`、`uvicorn`、`torch`，以及单测使用的 `httpx`。如果希望明确安装体积更小的 CPU-only 轮子，可先执行：

```powershell
neural-cortex\.venv\Scripts\python.exe -m pip install --index-url https://download.pytorch.org/whl/cpu "torch>=2.2"
neural-cortex\.venv\Scripts\python.exe -m pip install fastapi uvicorn httpx
```

本地虚拟环境与 `__pycache__` 已被仓库 `.gitignore` 忽略，不是项目交付物。

## 一键启动与运维

在仓库根目录优先用零依赖的 Node 运维脚本（自动探测 `BIONIC_PYTHON` → 本地 `.venv` → 系统 `python3` / `python` / Windows `py -3`）：

```bash
npm run cortex:doctor
npm run cortex:start
npm run cortex:status
npm run cortex:stop
```

等价命令为 `node scripts/neural-cortex.mjs <doctor|start|status|stop> [--cortex-dir <dir>] [--host <ip>] [--port <port>] [--python <path>] [--json]`。未传 `--port` 时读 `BIONIC_CORTEX_PORT`、`<dataDir>/config.json` 可选 `neuralCortex.endpoint`，最后回退 18765。`start` 以 detached/隐藏窗口后台启动 `server.py`，PID/日志仅写入 `<cortex-dir>/neural-cortex.pid` 与 `neural-cortex.log`；`/health` 必须包含 `ok===true`、`feature_dim===392` 与 `intuition` 子对象才认定为 neural-cortex，避免误认端口上的无关服务。`doctor` 完全只读：不创建目录、SQLite 或表，只报告 Python/依赖、端口/健康、权重与状态完整性及 pending/held 计数；`status` 返回召回/直觉版本、冷启动、分支数和日志路径。

以上 CLI 现在与 Host 的 `lib/neural-supervisor.js` 共用实现。v2.0.1 起插件会在 Host 生命周期中自动静默 `ensureRunning()`：并发触发单飞合并，在线外部服务直接 `external` 复用，缺失环境只探测一次进入 `env_unavailable`，`managed` 子进程意外退出由心跳指数退避重启（默认最多 3 次），`dispose` 只停自己 owner-token 匹配的 PID。环境变量 `BIONIC_NO_AUTO_START=1` 可关闭自动托管；`npm run cortex:*` 仍可手动诊断或启停，手动启动的服务不带 Host owner token，Host 退出不会杀它。Python 候选（含 Windows `py -3`）会先经 `sys.executable` 解析并缓存为真实解释器路径再用于后续进程启动。5 分钟心跳可在空闲时调用 `engine.runMicroNap()`：只做神经 NREM 巩固（冷启动破冰或日常 idle 巩固），不调用主模型、不写梦境或日记；与 `/dream` 共享互斥锁。

也可以前台直接启动（便于调试）：

在仓库根目录：

```powershell
neural-cortex\.venv\Scripts\python.exe neural-cortex\server.py
```

macOS / Linux：

```bash
neural-cortex/.venv/bin/python neural-cortex/server.py
```

默认监听 `http://127.0.0.1:18765`，服务只能通过 `127.0.0.1` 访问。常用参数：

```text
--host 127.0.0.1
--port 18765
--cortex-dir C:\Users\<you>\.dsh\bionic-soul\cortex
--expansion-sample-threshold 2000
--replay-loss-threshold 0.7
--loss-rebound-ratio 0.25
--branch-active-threshold 0.02
```

也可用环境变量 `BIONIC_CORTEX_HOST`、`BIONIC_CORTEX_PORT`、`BIONIC_CORTEX_DIR`、`BIONIC_CORTEX_EXPANSION_SAMPLE_THRESHOLD`、`BIONIC_CORTEX_REPLAY_LOSS_THRESHOLD`、`BIONIC_CORTEX_LOSS_REBOUND_RATIO`、`BIONIC_CORTEX_BRANCH_ACTIVE_THRESHOLD`。未指定时，运行时目录默认为 `~/.dsh/bionic-soul/cortex/`，与插件的全局 cortex 目录一致。FastAPI 交互文档位于 `/docs`。`--branch-active-threshold` 应与 Node 的 `pruneGateThreshold` 使用同一口径（默认均为 `0.02`）。

## 目录与数据分离

所有可变文件只在 cortex 运行时目录内：

```text
~/.dsh/bionic-soul/cortex/
├── neural_weights.pt                      当前权重（首次 /train 或 /expand 后出现）
├── neural_snapshots/
│   └── neural_weights_v<version>.pt       历史权重与拓扑快照
├── neural_replay.jsonl                    有界的 Experience Replay 样本
├── neural_state.json                      版本、分支、拓扑清单与更新时间
├── intuition_weights.pt                   独立直觉网络（首次 /intuition/train 后出现）
├── intuition_snapshots/intuition_weights_v<n>.pt
├── intuition_replay.jsonl                 直觉 replay（最多 256 条，训练前快照包含它）
├── intuition_state.json                   weights_version / latent[64] / 训练及睡眠计数
├── memory_cortex.sqlite                   记忆库及 neural_training_buffer
│                                           （另有 neural_intuition_buffer）
└── ...
```

模型权重、快照、回放和 SQLite 训练缓冲均**不写入代码仓库**。冷启动且未训练时，服务只持有进程内初始化的 v0 模型，不写权重文件；第一次成功训练或主动扩张才原子写入 `neural_weights.pt`。

服务启动不会改写已有数据库或配置文件。新增的 `neural_training_buffer` 表使用幂等的 `CREATE TABLE IF NOT EXISTS`，旧字段与旧数据保持不变。

## 模型与特征契约

### 拓扑

- **Trunk 主干**：`392 → 128 → 32 → 1`，输出主干 logit。
- **Micro-Expert Branches**：初始 `0` 个，硬上限 `max_branches = 4`；每个分支是极轻量 `392 → 16 → 1` 残差 logit 专家（`Linear → ReLU → Linear`）。
- **Gate / Router**：分支存在时，单层 `Linear(392 → 1+k)` 经 `softmax` 给出 `[trunk, branch_0, …, branch_{k-1}]` 权重；按权重汇总所有 logit 后经 `sigmoid` 得到最终 `neural_score`。
- 分支数为 0 时**不计算 gate**，直接 `sigmoid(trunk_logit)`，开销与早期单一 MLP 完全一致。
- 主干在 0 分支时约 5.45 万参数（约 0.22 MB fp32）；每个分支约 6,305 参数，即使满 4 分支整体仍只有约 0.3 MB 权重。

### 零初始化扩张

`ExpandableMicroMoE.expand_branch(name?, freeze_trunk=False)`：

- 新分支输入层以极小随机值（`std=0.01`）初始化；输出层**权重与偏置全部为 0**，所以新分支贡献严格为 0。
- 新 gate 行权重接近 0，偏置初始化为很强负值 `-20.0`（比 `-4.0` 更接近数学恒等），使 trunk 的 gate 权重在浮点精度内仍接近 1。
- 在同一批输入上，扩张前后 `neural_score` 差异的验收阈值为 `< 1e-3`，实测远小于该值。
- `freeze_trunk=True` 是软保护：主干参数学习率降为 `0.1x`，新分支与 gate 保持 `1.0x`；该比例随 `arch.trunk_lr_scale` 持久化。
- 扩张不是训练：若尚未发生任何 `/train`，即使版本号因扩张而增长，`cold_start` 仍为 `true`。

### 自描述 checkpoint

`weights_version` 与 `version` 同时保存在 checkpoint 顶层。每个 `neural_weights.pt` 和快照都带完整拓扑：

```json
{
  "version": 2,
  "weights_version": 2,
  "arch": {
    "input_dim": 392,
    "trunk_hidden": [128, 32],
    "branch_hidden": 16,
    "max_branches": 4,
    "trunk_lr_scale": 1.0,
    "branches": [
      {
        "id": "b1",
        "created_at": 1700000000,
        "last_active_at": 1700000000,
        "avg_gate_weight": 0.0
      }
    ]
  },
  "trained": true,
  "training_stats": { "total_training_samples": 24 },
  "state_dict": {}
}
```

加载权重与 `POST /rollback` 都会**先解析 `arch` 重建对应分支数/ gate 形状的模型，再加载 `state_dict`**，所以 0 分支、1 分支、剪枝后的不同结构之间可以逐级回滚而不会出现 `size mismatch`。`neural_state.json` 也记录同样信息用于监视和排错。

### 392 维输入特征

候选的 `features` 数组固定 392 项，顺序不可变：

| 下标 | 含义 |
|---|---|
| `0..191` | Query 哈希向量（现有 `vectorize`） |
| `192..383` | 候选情景的 `vector` |
| `384` | 两个向量的余弦相似度，`[-1, 1]` |
| `385` | 年龄 `log1p(ageDays) / log1p(3650)`，截断到 `[0, 1]` |
| `386` | 记忆衰减度 `1 - retention(episode, now)` |
| `387` | Query 情绪与候选情绪原型的匹配度，`[0, 1]` |
| `388` | `log1p(max(0, k)) / log1p(20)`，截断到 `[0, 1]` |
| `389..391` | 记忆层级 one-hot：`clear`、`summarized`、`faded` |

`k` 是历史显式强化次数；情绪原型对应 `lib/text.js` 的六种 `toneLabel()` 标签，未知 tone 回退到 `valence=0, arousal=e/2`。层级沿用插件已有的清晰/梗概/褪色分带。

## HTTP API

### `GET /health`

```json
{
  "ok": true,
  "status": "ok",
  "model_loaded": true,
  "weights_version": 0,
  "cold_start": true,
  "trained": false,
  "branch_count": 0,
  "max_branches": 4,
  "feature_dim": 392,
  "branches": [],
  "branch_active_threshold": 0.02
}
```

`weights_version === 0` 且没有训练过时为冷启动；扩张过但从未训练时版本号可能大于 0，但 `cold_start` 仍为 `true`。`branches` 是剪枝治理需要的分支摘要：`id / created_at / last_active_at / avg_gate_weight`。每次 `/rerank`、`/train` 会按当次平均 gate 权重做 EMA 更新，并写入 `neural_state.json`；只有均值达到 `branch_active_threshold` 才刷新 `last_active_at`。新分支以 `last_active_at = created_at` 初始化，不会在未满静默天数时就成为剪枝候选。损坏而无法加载的权重文件会让健康检查返回 `model_loaded: false`，但不会被静默覆盖。

### `POST /rerank`

请求体（数组长度是契约的一部分；`query.vector` 192 项，每个候选的 `features` 392 项）：

```json
{
  "query": { "vector": [192 个数字], "valence": 0.2, "arousal": 0.4 },
  "candidates": [
    { "id": "ep_abc", "features": [392 个数字] }
  ]
}
```

响应：

```json
{
  "ok": true,
  "scores": [
    { "id": "ep_abc", "neural_score": 0.73 }
  ],
  "weights_version": 1,
  "cold_start": false,
  "branch_count": 0
}
```

返回所有输入候选的分数，按分数降序；Node 侧以 ID 对应融合。输入超过 64 个候选、ID 重复、维度错误、非有限数字或越界分数都会被视为非法响应并触发传统召回降级。

**冷启动保护：** 响应总会带 `weights_version` 与 `cold_start`。`cold_start === true`（初始 v0，或只扩张未训练的版本）时 Node 侧自动把本次有效 `blendWeight` 置为 0，保持 v1.3.4 原排序，但照常保存召回特征快照并在再巩固时写入正负样本。只有 `/train` 成功、模型真正训练过后才使用配置的 `blendWeight`：`final = (1-w) * legacy + w * neural`。回滚到未训练快照会重新触发冷启动保护。

### `POST /train`

```json
{
  "samples": [
    { "features": [392 个数字], "label": 1, "weight": 1.0 },
    { "features": [392 个数字], "label": 0, "weight": 0.5 }
  ],
  "allow_auto_expand": false
}
```

`label=1` 是召回后被显式使用/再巩固的记忆，`label=0` 是展示过但未被使用的被动候选。单次最多 256 条；`weight` 必须在 `[0, 10]`，且权重和大于 0。`allow_auto_expand` 默认 `false`。

每次训练会把新样本与 `neural_replay.jsonl` 中按类别平衡选出的高权重历史样本（最多 64 条）合并，使用加权 BCE 做 6 个 epoch 的小批量 AdamW 增量训练。成功时：

1. 先把旧权重、旧拓扑与训练前的 replay 缓冲写到 `neural_snapshots/neural_weights_v<old>.pt`；
2. 原子替换 `neural_weights.pt`；
3. 更新回放缓冲和 `neural_state.json`。

返回包含 `ok`、`weights_version`、`trained_weights_version`、`previous_version`、`cold_start`、`samples_received`、`replay_samples`、`samples_used`、`loss`、`replay_loss_before`、`replay_loss`、`total_training_samples`、`expansion_suggested`、`auto_expanded`、`auto_expanded_branch_id`、`branch_count`、`max_branches`。

**容量瓶颈遥测与受控自动扩张：**

- `total_training_samples` 是跨调用累计的新增训练样本数。
- 训练后对回放集重新计算 loss（同时保留训练前 loss）。当累计样本达到 `expansion_sample_threshold`（默认 `2000`）且回放 loss 高于 `replay_loss_threshold`（默认 `0.7`）或相对训练前反弹超过 `loss_rebound_ratio`（默认 `0.25`）时，返回 `expansion_suggested: true`；仅检测，不自动扩张。
- 只有请求显式传 `"allow_auto_expand": true` 且 `branch_count < max_branches` 时，才在本次训练生成版本之后再追加一个 `b<n>` 分支，并再保存一个版本。此时 `weights_version` 是自动扩张后的最终版本，`trained_weights_version` 是训练完成时的版本。到达上限时 `expansion_suggested` 仍可为真，但 `auto_expanded: false`，不报错。
- 阈值可用 CLI 参数或环境变量配置用于测试（见启动说明）。

### `POST /rem-dream`

用当前权重（至少已训练一次，非冷启动）在隐空间制造可复现的跨时间碰撞。请求：

```json
{
  "seeds": [{ "id": "ep_new", "features": [392 个数字] }],
  "candidates": [{ "id": "ep_old", "features": [392 个数字] }],
  "max_pairs": 3,
  "noise_scale": 0.15,
  "alpha": 0.6,
  "seed": 12345
}
```

- `max_pairs` 为 `1..10`；`seed` 可省略，响应总会返回 `seed_used`，相同输入与 seed 结果一致。冷启动（未训练，包括只扩张未训练）返回 `cold_start:true, pairs:[]`，不报错。
- 主干最后隐藏层（ReLU 后 32 维）单位化得到隐表征；`z_mix = normalize(alpha*z_seed + (1-alpha)*z_anchor + noise)`。
- **原始相似度只取记忆向量切片 `features[192:384]`**，`raw_cosine_similarity` 是该 192 维余弦；`latent_similarity` 是 `z_mix` 与候选隐表征的余弦。不会把 Query 切片、`features[384]=1.0` 或其他标量元数据混入原始语义相似度。
- 候选选择对原始相似度高者做软惩罚，并使用每个 seed、anchor、collided 均互异且跨对不重复的 ID；候选不足安全返回空/较少 pairs。
- 分支存在时 `gate_weights` 是 seed、anchor、collided 三者 gate 权重的均值（键为 `trunk` 和分支 ID，和为 1），`dominant_branch` 是最大路由；0 分支时两者均为 `null`，`active_branches` 为 `[]`。

响应示例：

```json
{
  "ok": true,
  "weights_version": 2,
  "cold_start": false,
  "seed_used": 12345,
  "branch_count": 1,
  "active_branches": ["b1"],
  "pairs": [{
    "seed_id": "ep_new",
    "anchor_id": "ep_anchor",
    "collided_id": "ep_old",
    "latent_similarity": 0.84,
    "raw_cosine_similarity": 0.12,
    "dominant_branch": "b1",
    "gate_weights": { "trunk": 0.2, "b1": 0.8 }
  }]
}
```

Node 侧会用同一套 392 维 `neuralFeatures` 生成种子/候选特征：近期 `user_stated` 情景做种子、更早的事实情景做候选（排除已删除/种子自身，候选截到 `remCandidateLimit`）。碰撞作为 REM 素材注入普通造梦 Prompt 与离线 batch Prompt，并随梦以 `neural_rem` 保存。

### `POST /expand`

请求体可省略，也可传：

```json
{ "name": "b1", "freeze_trunk": false }
```

新增一个微型专家分支，自动保存旧的拓扑快照并把权重版本加 1。`name` 省略时生成下一个空闲的 `b<n>`。响应包含 `branch_id`、`branch_count`、`weights_version`、`previous_version`、`cold_start`、`trunk_lr_scale`。达到 `max_branches=4` 时返回 HTTP 409 与明确的 `branch limit reached` 错误，不改变版本号、拓扑或模型。

### `POST /prune`

请求体：

```json
{ "branch_id": "b1", "min_inactive_seconds": 86400 }
```

按 `branch_id` 剪除指定分支，压缩 gate 行与分支索引并保存新版本快照；返回 `branch_id`、`branch_count`、`weights_version`。`min_inactive_seconds` 可选；提供时会检查该分支的 `last_active_at`，仍活跃则返回 HTTP 409。未知分支返回 HTTP 404。剪枝可把分支数降到 0，此时恢复直接走主干。

`avg_gate_weight` 记录分支 gate 权重的 EMA（`/rerank` 和 `/train` 都会更新并落盘到 `neural_state.json`）。只有在该次计算中分支的平均 gate 权重达到 `branch_active_threshold`（CLI `--branch-active-threshold` / 环境变量 `BIONIC_CORTEX_BRANCH_ACTIVE_THRESHOLD`，默认 `0.02`）时才刷新 `last_active_at`。新分支以 `last_active_at = created_at` 初始化且 gate 初始权重极小；即使均值低于阈值，也要先超过静默天数才可能成为剪枝候选。

### `POST /rollback`

无请求体或传 `{}`。恢复最高的旧版本快照，先按它的 `arch` 重建拓扑再加载权重；同时恢复快照内的 replay 历史（旧快照没有该字段时保持原行为），随后以原子方式写回当前权重并消费该快照。这使 Node 质量验收把一次训练判为回归并回滚后，被拒样本不会继续留在 replay 中污染训练。成功返回：

```json
{
  "ok": true,
  "weights_version": 1,
  "rolled_back_from": 2,
  "cold_start": false,
  "branch_count": 0,
  "max_branches": 4
}
```

无快照时返回 HTTP 409。回滚到未训练版本会重新触发冷启动保护。

**版本说明：** `/train`、`/expand`、`/prune` 三种持久化操作各自产生一个新版本并保留其前一个版本的拓扑快照。`/rollback` 每次退一级；例如训练得到 v1（0 分支）→ 扩张得到 v2（1 分支）→ 在 v2 上训练得到 v3（1 分支）→ 回滚至 v2（1 分支）→ 再回滚至 v1（0 分支）。

### 直觉 API（v2.0 第三步）

直觉模型 `SubconsciousIntuitionNet` 与召回模型完全独立：`216 → Linear(64) → tanh → GRUCell(64)`；`h` 是服务内唯一全局 64 维潜状态，没有 session/分支维度。它没有独立的 afterglow 投影层：

- `affect_head(64→4)`：`valence` 用 tanh（`-1..1`），`arousal / curiosity / sleepiness` 用 sigmoid。
- `voice_head(64→4)`：`directness / warmth / playfulness / mirroring` 全是 sigmoid。
- `instinct_proj(192→32)` + `instinct_fuse(96→32→1)`：对候选本能规则向量逐条打 0..1 分；不写回规则文件。
- sleep 复用主输入投影：`h ← decay*h + weight*tanh(input_proj([rem_vec192, 0×24]))`。`cold_start===true` 时只乘 decay、不注入余韵，`rem_afterglow_used:false`。

`POST /intuition/step`（Node 默认预算 `intuitionTimeoutMs=80`）：

```json
{
  "turn_features": [216 个数字],
  "instincts": [{ "id": "skill_1", "features": [192 个数字] }],
  "dry_run": false
}
```

`dry_run:true` 只计算不写 `h`/状态文件；正常 step 即使冷启动也推进 `h`。响应：

```json
{
  "ok": true, "intuition_version": 1, "weights_version": 1, "cold_start": false,
  "affect": { "valence": 0.2, "arousal": 0.6, "curiosity": 0.8, "sleepiness": 0.1 },
  "voice": { "directness": 0.7, "warmth": 0.5, "playfulness": 0.3, "mirroring": 0.6 },
  "instinct_scores": [{ "id": "skill_1", "score": 0.64 }],
  "latent_norm": 1.23, "latent_updated_at": 1700000000000
}
```

`POST /intuition/train`：`{"samples":[...1..256 条]}`。每条样本支持 `id`、`session_id`、`observed_turn`、`reaction_turn`、`turn_features`（216）、`targets`、`head_weights`、可选的 `target_weights`、`instinct_feedback`（`id / features[192] / label / weight`）。`targets.affect` / `targets.voice` 只出现实际观察到的键；缺失/null 保持 mask，不补 0。`target_weights` 在 `[0,10]`，用于低锚点（如 `curiosity=0.15`）以较小权重参与，不会被当成满权重标签。loss 按 group 内时间顺序传 GRU（最多 16 步），valence MSE、其余 BCEWithLogits、instinct 加权 BCE 逐 head 归一。训练 6 epoch，保留最多 256 条 replay，先保存旧权重+旧 replay 快照再递增版本；在 `intuition_state.json` 保存 `h` 全精度。响应：`ok, pre_version, post_version, intuition_version, weights_version, trained_samples, replay_samples, loss, replay_loss_before, replay_loss_after, cold_start, snapshot_saved`。

`POST /intuition/sleep`：`{"decay":0.35,"afterglow_weight":0.2,"rem_afterglow_vector":[192 个数字]}`（vector 可省略）。返回 `latent_norm_before/after`、`latent_updated_at`、`rem_afterglow_used` 等；不训练权重，也不写 recall 状态。

`POST /intuition/rollback`：无 body/`{}`。恢复最近一份 intuition 快照（权重与 replay），消耗该快照，**保留当前 64 维 latent 不动**，返回 `weights_version, rolled_back_from, cold_start, latent_retained:true`。无快照 HTTP 409。直觉的权重文件、快照、replay、版本与 recall 的 `/rollback` 完全独立；`GET /health` 的 `intuition` 字段提供 `model_loaded / weights_version / cold_start / trained / latent_updated_at` 等只读状态，不改变原来 top-level 的召回字段。

## Node 侧超时与熔断

`lib/neural-client.js` 使用 Node 内置 `fetch`，没有额外 npm 依赖。`/rerank` 的默认总截止时间是 80 ms（覆盖连接、响应头和响应体）；超时、连接失败、HTTP 错误、非法 JSON 或非法分数都会让 `recallWithNeural()` 返回与 v1.3.4 逐项一致的旧结果，不向主流程抛异常。离线训练使用独立的 `trainTimeoutMs`，REM 使用 `dreamTimeoutMs`；这两类慢超时不增加 `/rerank` 熔断器的失败计数。连接拒绝（如 `ECONNREFUSED`）仍会作为服务下线的共享信号。

连续 3 次失败后熔断 30 秒；冷却期间不再发请求，到期只允许一个半开探测。成功则恢复在线，失败则重新进入冷却。`engine.state().neural_cortex`（经现有 `/state` 暴露）包含 `online/degraded/circuit_open/disabled` 状态、连续失败次数、最近错误、权重版本与最近分支计数。

同步旧 API（`recall`、`renderContext`、`renderEphemeral`）始终不访问网络；真实对话、`/memory recall` 和 `bionic_memory recall` 使用新增的异步路径。`flushNeuralTraining()` 仍可作为手动入口；`/dream` 现已自动走共享质量验收路径：先 `GET /health` 记下 pre version，再强制 `allow_auto_expand:false` 调用 `/train`；如果回放 Loss 绝对恶化超过 `maxReplayLossRegression`，会 `/rollback` 并检查版本恢复。Node 将拒绝批次标记为 `held_at/held_reason`，保留 `consumed_at=0` 供复核，后续训练查询会排除它。新分支扩张与剪枝仅作为待审提案，`/evolve approve` 或 `/evolve rollback-neural` 才会执行相应控制接口。

`NeuralClient.intuitionStep/intuitionTrain/intuitionSleep/intuitionRollback` 使用各自的 `intuitionTimeoutMs`（step 默认 80ms）/ `trainTimeoutMs` / `dreamTimeoutMs` / `controlTimeoutMs`；其成功/失败只更新 `last_intuition_*`，**不调用** recall 的 `_recordSuccess/_recordFailure/_noteOfflineFailure`，所以直觉超时不会打开或重置召回熔断器。`Engine.renderContextWithNeural` 先完成召回再单独尝试直觉 step，任一步失败都退回同步上下文；`renderContextWithNeural/renderEphemeralWithNeural` 的 `turn` 提供时，同 session/turn/query 的结果会在进程内缓存，避免同一轮重复推进 GRU。`/dream` 中直觉 NREM 与召回 `consolidateNeuralNrem` 各自 try/catch、各自开关；`engine.flushIntuitionTraining({qualityGate:true})` 质量闸和 `metaEvolver.rollbackIntuition()`（`/evolve rollback-intuition`）记录到 `neural_history` 的 `module:"intuition"` 项。`Engine.state().neural_cortex.intuition` 与 `telemetry.json.neural.intuition` 暴露最近 step/dream、pending 数、有效 mood；`visual.js#moodFromState` 优先读取 `effective_mood`，旧 state 无该字段时行为不变。

## 测试

在仓库根目录执行：

```powershell
$env:PYTHONDONTWRITEBYTECODE = "1"
neural-cortex\.venv\Scripts\python.exe -m unittest discover -s neural-cortex\tests -p "test_*.py" -v
node test/neural-fallback-smoke.mjs
node test/neural-cortex-smoke.mjs
node test/neural-dream-smoke.mjs
node test/neural-governance-smoke.mjs
node test/neural-intuition-smoke.mjs
node test/v1-upgrade-smoke.mjs
node test/neural-ops-smoke.mjs
node test/neural-autonomic-smoke.mjs
```

`test_model.py` 覆盖零破坏扩张、跨结构回滚、分支上限与剪枝、自动扩张/遥测、分支 EMA 落盘、REM 确定性/无自匹配/192 维原始相似度、replay 回滚、HTTP 契约与冷启动；`test_intuition.py`（共 6 个）覆盖 GRU 跨步/重启/dry-run、mask 多任务训练与 target weights、版本快照/replay、回滚保留 latent、sleep decay 与复用主输入投影、HTTP 契约与非法输入。Node 端到端测试覆盖真实服务的 `/rerank`、`/train`、`/rem-dream`、`/intuition/step`、`/intuition/train`、`/intuition/sleep`、`/intuition/rollback`、`/expand`、`/prune`、`/rollback`、停服降级、回归质量闸、held 样本、惰性直觉提示与 Top-K、回归自动回滚、`/evolve rollback-intuition`、提案去重与显式审批/回滚。`v1-upgrade-smoke` 验证 v1.3.4 目录启动只读、新 schema 补齐与无服务降级；`neural-ops-smoke` 验证运维脚本生命周期、严格只读 doctor、held 清理命令、locale 对齐与客户端语法；`neural-autonomic-smoke` 覆盖 Host 单飞托管、owner-token 处置、external 复用、env_unavailable 一次性降级、心跳退避重启、真实微睡眠冷启动与回滚、旧 Tier 0 哈希与脱敏 status。端到端测试默认寻找 `neural-cortex/.venv` 的解释器，也可用 `NEURAL_CORTEX_PYTHON` 指定。所有测试只使用系统临时目录，并在结束后清理；不会读取或写入真实的 `~/.dsh/bionic-soul` 数据。
