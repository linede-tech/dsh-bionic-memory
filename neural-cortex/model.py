"""Expandable micro-MoE memory reranker with runtime-only persistence.

Topology:
  * a 392 -> 128 -> 32 -> 1 trunk MLP;
  * zero or more tiny residual expert branches, each 392 -> 16 -> 1;
  * a gated router (softmax over [trunk, branch_0, ...]) once branches exist.

Every checkpoint carries its own architecture metadata so a rollback can rebuild
an older branch topology before loading its state_dict. All mutable state
(weights, snapshots, replay samples) stays under the caller-provided cortex
directory; no training data lives in the repository.
"""

from __future__ import annotations

import copy
import json
import logging
import math
import os
import random
import re
import secrets
import tempfile
import threading
import time
from pathlib import Path
from typing import Any, Iterable

import torch
from torch import nn
from torch.nn import functional as F


FEATURE_DIM = 392
QUERY_VECTOR_DIM = 192
HIDDEN_1 = 128
HIDDEN_2 = 32
BRANCH_HIDDEN = 16
MAX_BRANCHES = 4
MAX_RERANK_CANDIDATES = 64
MAX_TRAIN_SAMPLES = 256
REPLAY_LIMIT = 64
REPLAY_PER_CLASS = 128
TRAIN_EPOCHS = 6
TRAIN_BATCH_SIZE = 64
LEARNING_RATE = 1e-3
WEIGHT_DECAY = 1e-4

# A new branch starts with a zero-output layer and an almost-closed gate. The
# strong negative bias (rather than a small -4) guarantees that expansion is
# numerically invisible even for confident logistic outputs.
GATE_INIT_BIAS = -20.0
GATE_INIT_WEIGHT_STD = 1e-4
BRANCH_INPUT_INIT_STD = 0.01
DEFAULT_BRANCH_ACTIVE_THRESHOLD = 0.02
GATE_EMA_ALPHA = 0.25
FREEZE_TRUNK_LR_SCALE = 0.1
RAW_VECTOR_START = 192
RAW_VECTOR_END = 384
REM_RAW_SIMILARITY_PENALTY = 0.25
MAX_REM_SEEDS = 64
MAX_REM_CANDIDATES = 256
MAX_REM_PAIRS = 10

DEFAULT_EXPANSION_SAMPLE_THRESHOLD = 2000
DEFAULT_REPLAY_LOSS_THRESHOLD = 0.7
DEFAULT_LOSS_REBOUND_RATIO = 0.25

LOGGER = logging.getLogger("dsh.neural_cortex")
SNAPSHOT_RE = re.compile(r"^neural_weights_v(\d+)\.pt$")


class CortexInputError(ValueError):
    """A malformed rerank/train/expand/prune request."""


class ModelUnavailableError(RuntimeError):
    """The service could not load its current checkpoint."""


class RollbackUnavailableError(RuntimeError):
    """No previous weights snapshot exists."""


class BranchLimitError(RuntimeError):
    """The configured maximum number of expert branches has been reached."""


class BranchNotFoundError(RuntimeError):
    """A prune request referenced an unknown branch id."""


class BranchStillActiveError(RuntimeError):
    """A guarded prune request targeted a branch that is still active."""


class MicroExpertBranch(nn.Module):
    """Tiny residual expert: 392 -> 16 -> 1 logit contribution."""

    def __init__(self, input_dim: int = FEATURE_DIM, hidden_dim: int = BRANCH_HIDDEN) -> None:
        super().__init__()
        self.fc1 = nn.Linear(input_dim, hidden_dim)
        self.fc2 = nn.Linear(hidden_dim, 1)

    def forward(self, inputs: torch.Tensor) -> torch.Tensor:
        return self.fc2(F.relu(self.fc1(inputs))).reshape(-1)


class ExpandableMicroMoE(nn.Module):
    """Trunk + zero-or-more gated micro-expert branches."""

    def __init__(
        self,
        *,
        input_dim: int = FEATURE_DIM,
        trunk_hidden: tuple[int, ...] | list[int] = (HIDDEN_1, HIDDEN_2),
        branch_hidden: int = BRANCH_HIDDEN,
        max_branches: int = MAX_BRANCHES,
        branch_count: int = 0,
    ) -> None:
        super().__init__()
        self.input_dim = int(input_dim)
        self.trunk_hidden = [int(width) for width in trunk_hidden]
        self.branch_hidden = int(branch_hidden)
        self.max_branches = int(max_branches)
        layers: list[nn.Module] = []
        previous = self.input_dim
        for width in self.trunk_hidden:
            layers.extend([nn.Linear(previous, width), nn.ReLU()])
            previous = width
        layers.append(nn.Linear(previous, 1))
        self.trunk = nn.Sequential(*layers)
        self.branches = nn.ModuleList(
            [MicroExpertBranch(self.input_dim, self.branch_hidden) for _ in range(int(branch_count))]
        )
        self.gate: nn.Linear | None = (
            nn.Linear(self.input_dim, 1 + int(branch_count)) if branch_count > 0 else None
        )
        self.trunk_lr_scale = 1.0

    @property
    def branch_count(self) -> int:
        return len(self.branches)

    def gate_weights(self, inputs: torch.Tensor) -> torch.Tensor | None:
        if self.gate is None:
            return None
        return torch.softmax(self.gate(inputs), dim=1)

    def forward_with_hidden(self, inputs: torch.Tensor) -> dict[str, Any]:
        """Forward pass that also exposes trunk/branch representations and gates."""
        trunk_hidden = inputs
        for layer in self.trunk[:-1]:
            trunk_hidden = layer(trunk_hidden)
        trunk_logit = self.trunk[-1](trunk_hidden).reshape(-1)
        branch_hidden: list[torch.Tensor] = []
        branch_logits: list[torch.Tensor] = []
        for branch in self.branches:
            hidden = F.relu(branch.fc1(inputs))
            branch_hidden.append(hidden)
            branch_logits.append(branch.fc2(hidden).reshape(-1))
        gate_weights = self.gate_weights(inputs)
        if gate_weights is None:
            logits = trunk_logit
        else:
            all_logits = torch.stack([trunk_logit, *branch_logits], dim=1)
            logits = (gate_weights * all_logits).sum(dim=1)
        return {
            "trunk_hidden": trunk_hidden,
            "branch_hidden": branch_hidden,
            "gate_weights": gate_weights,
            "logits": logits,
            "scores": torch.sigmoid(logits),
        }

    def forward(self, inputs: torch.Tensor) -> torch.Tensor:
        trunk_logit = self.trunk(inputs).reshape(-1)
        if len(self.branches) == 0:
            # Exactly the old single-MLP inference path: no gate is evaluated.
            return trunk_logit
        branch_logits = [branch(inputs) for branch in self.branches]
        all_logits = torch.stack([trunk_logit, *branch_logits], dim=1)
        weights = self.gate_weights(inputs)
        if weights is None:
            raise RuntimeError("branches exist without a gate")
        return (weights * all_logits).sum(dim=1)

    def _append_gate_row(self) -> None:
        """Append an almost-closed gate row while preserving existing rows."""
        old_gate = self.gate
        new_out = 2 if old_gate is None else old_gate.out_features + 1
        new_gate = nn.Linear(self.input_dim, new_out)
        with torch.no_grad():
            new_gate.weight.zero_()
            new_gate.bias.zero_()
            if old_gate is not None:
                new_gate.weight[: old_gate.out_features].copy_(old_gate.weight)
                new_gate.bias[: old_gate.out_features].copy_(old_gate.bias)
            # The new branch row adds a tiny input-dependent perturbation around
            # a large negative bias; its expert output is exactly zero below.
            new_gate.weight[-1].normal_(mean=0.0, std=GATE_INIT_WEIGHT_STD)
            new_gate.bias[-1] = GATE_INIT_BIAS
        self.gate = new_gate

    def expand_branch(self, name: str | None = None, freeze_trunk: bool = False) -> int:
        """Grow one zero-init micro-expert and return its branch index."""
        del name  # Branch ids and timestamps are owned by NeuralCortex metadata.
        if len(self.branches) >= self.max_branches:
            raise BranchLimitError(
                f"branch limit reached: {self.max_branches} branches already exist"
            )
        branch = MicroExpertBranch(self.input_dim, self.branch_hidden)
        with torch.no_grad():
            nn.init.normal_(branch.fc1.weight, mean=0.0, std=BRANCH_INPUT_INIT_STD)
            nn.init.zeros_(branch.fc1.bias)
            # Zero output weights AND bias make the new expert contribute 0.
            nn.init.zeros_(branch.fc2.weight)
            nn.init.zeros_(branch.fc2.bias)
        self.branches.append(branch)
        self._append_gate_row()
        if freeze_trunk:
            # "freeze" is a soft protection: trunk learns at 0.1x, new experts
            # and gate retain the full learning rate.
            self.trunk_lr_scale = FREEZE_TRUNK_LR_SCALE
        return len(self.branches) - 1

    def prune_branch(self, index: int) -> None:
        """Remove one branch, compact remaining gate rows and branch indices."""
        count = len(self.branches)
        if index < 0 or index >= count:
            raise IndexError(f"branch index out of range: {index}")
        keep_rows = [0] + [1 + offset for offset in range(count) if offset != index]
        if self.gate is not None:
            if len(keep_rows) == 1:
                self.gate = None
            else:
                old_gate = self.gate
                new_gate = nn.Linear(self.input_dim, len(keep_rows))
                with torch.no_grad():
                    new_gate.weight.copy_(old_gate.weight[keep_rows])
                    new_gate.bias.copy_(old_gate.bias[keep_rows])
                self.gate = new_gate
        del self.branches[index]


def _finite_number(value: Any, name: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise CortexInputError(f"{name} must be a finite number")
    number = float(value)
    if not math.isfinite(number):
        raise CortexInputError(f"{name} must be finite")
    return number


def _validate_vector(value: Any, dim: int, name: str) -> list[float]:
    if not isinstance(value, (list, tuple)):
        raise CortexInputError(f"{name} must be an array of {dim} numbers")
    if len(value) != dim:
        raise CortexInputError(f"{name} must have exactly {dim} numbers, got {len(value)}")
    return [_finite_number(item, f"{name}[{index}]") for index, item in enumerate(value)]


def validate_features(value: Any, name: str = "features") -> list[float]:
    return _validate_vector(value, FEATURE_DIM, name)


def _validate_query(query: Any) -> None:
    if not isinstance(query, dict):
        raise CortexInputError("query must be an object")
    _validate_vector(query.get("vector"), QUERY_VECTOR_DIM, "query.vector")
    if "valence" in query:
        value = _finite_number(query["valence"], "query.valence")
        if value < -1 or value > 1:
            raise CortexInputError("query.valence must be within [-1, 1]")
    if "arousal" in query:
        value = _finite_number(query["arousal"], "query.arousal")
        if value < 0 or value > 1:
            raise CortexInputError("query.arousal must be within [0, 1]")


def validate_rerank_request(payload: Any) -> list[tuple[str, list[float]]]:
    if not isinstance(payload, dict):
        raise CortexInputError("request body must be a JSON object")
    _validate_query(payload.get("query"))
    candidates = payload.get("candidates")
    if not isinstance(candidates, list):
        raise CortexInputError("candidates must be an array")
    if len(candidates) > MAX_RERANK_CANDIDATES:
        raise CortexInputError(
            f"candidates must contain at most {MAX_RERANK_CANDIDATES} items"
        )
    parsed: list[tuple[str, list[float]]] = []
    seen: set[str] = set()
    for index, candidate in enumerate(candidates):
        if not isinstance(candidate, dict):
            raise CortexInputError(f"candidates[{index}] must be an object")
        identifier = candidate.get("id")
        if not isinstance(identifier, str) or not identifier.strip():
            raise CortexInputError(f"candidates[{index}].id must be a non-empty string")
        if identifier in seen:
            raise CortexInputError(f"duplicate candidate id: {identifier}")
        seen.add(identifier)
        features = validate_features(
            candidate.get("features"), f"candidates[{index}].features"
        )
        parsed.append((identifier, features))
    return parsed


def validate_train_request(payload: Any) -> list[dict[str, Any]]:
    if not isinstance(payload, dict):
        raise CortexInputError("request body must be a JSON object")
    raw_samples = payload.get("samples")
    if not isinstance(raw_samples, list) or not raw_samples:
        raise CortexInputError("samples must be a non-empty array")
    if len(raw_samples) > MAX_TRAIN_SAMPLES:
        raise CortexInputError(f"samples must contain at most {MAX_TRAIN_SAMPLES} items")
    samples: list[dict[str, Any]] = []
    for index, raw in enumerate(raw_samples):
        if not isinstance(raw, dict):
            raise CortexInputError(f"samples[{index}] must be an object")
        features = validate_features(raw.get("features"), f"samples[{index}].features")
        label = raw.get("label")
        if isinstance(label, bool) or label not in (0, 1):
            raise CortexInputError(f"samples[{index}].label must be 0 or 1")
        weight_value = raw.get("weight", 1.0)
        weight = _finite_number(weight_value, f"samples[{index}].weight")
        if weight < 0 or weight > 10:
            raise CortexInputError(f"samples[{index}].weight must be within [0, 10]")
        samples.append(
            {"features": features, "label": int(label), "weight": float(weight)}
        )
    if "allow_auto_expand" in payload and not isinstance(payload["allow_auto_expand"], bool):
        raise CortexInputError("allow_auto_expand must be a boolean")
    return samples


def _validate_rem_items(raw: Any, name: str, max_items: int) -> list[dict[str, Any]]:
    if not isinstance(raw, list):
        raise CortexInputError(f"{name} must be an array")
    if len(raw) > max_items:
        raise CortexInputError(f"{name} must contain at most {max_items} items")
    parsed: list[dict[str, Any]] = []
    seen: set[str] = set()
    for index, item in enumerate(raw):
        if not isinstance(item, dict):
            raise CortexInputError(f"{name}[{index}] must be an object")
        identifier = item.get("id")
        if not isinstance(identifier, str) or not identifier.strip():
            raise CortexInputError(f"{name}[{index}].id must be a non-empty string")
        if identifier in seen:
            raise CortexInputError(f"duplicate {name} id: {identifier}")
        seen.add(identifier)
        features = validate_features(item.get("features"), f"{name}[{index}].features")
        parsed.append({"id": identifier, "features": features})
    return parsed


def validate_rem_dream_request(payload: Any) -> dict[str, Any]:
    if not isinstance(payload, dict):
        raise CortexInputError("request body must be a JSON object")
    seeds = _validate_rem_items(payload.get("seeds", []), "seeds", MAX_REM_SEEDS)
    candidates = _validate_rem_items(
        payload.get("candidates", []), "candidates", MAX_REM_CANDIDATES
    )
    max_pairs_value = _finite_number(payload.get("max_pairs", 3), "max_pairs")
    if not max_pairs_value.is_integer() or max_pairs_value < 1 or max_pairs_value > MAX_REM_PAIRS:
        raise CortexInputError(f"max_pairs must be an integer within [1, {MAX_REM_PAIRS}]")
    noise_scale = _finite_number(payload.get("noise_scale", 0.15), "noise_scale")
    if noise_scale < 0 or noise_scale > 1:
        raise CortexInputError("noise_scale must be within [0, 1]")
    alpha = _finite_number(payload.get("alpha", 0.6), "alpha")
    if alpha < 0 or alpha > 1:
        raise CortexInputError("alpha must be within [0, 1]")
    raw_seed = payload.get("seed")
    if raw_seed is None:
        seed = None
    elif isinstance(raw_seed, bool) or not isinstance(raw_seed, int) or raw_seed < 0:
        raise CortexInputError("seed must be a non-negative integer when provided")
    else:
        seed = raw_seed
    return {
        "seeds": seeds,
        "candidates": candidates,
        "max_pairs": int(max_pairs_value),
        "noise_scale": noise_scale,
        "alpha": alpha,
        "seed": seed,
    }


def _unit_vector(values: Iterable[float]) -> list[float]:
    vector = [float(value) for value in values]
    norm = math.sqrt(sum(value * value for value in vector))
    if norm <= 1e-12:
        return [0.0] * len(vector)
    return [value / norm for value in vector]


def _cosine(a: list[float], b: list[float]) -> float:
    if len(a) != len(b) or not a:
        return 0.0
    norm_a = math.sqrt(sum(value * value for value in a))
    norm_b = math.sqrt(sum(value * value for value in b))
    if norm_a <= 1e-12 or norm_b <= 1e-12:
        return 0.0
    return sum(x * y for x, y in zip(a, b)) / (norm_a * norm_b)


def _dot(a: list[float], b: list[float]) -> float:
    return sum(x * y for x, y in zip(a, b))


def _atomic_write_bytes(path: Path, writer: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(
        prefix=f".{path.name}.", suffix=".tmp", dir=str(path.parent)
    )
    os.close(fd)
    try:
        writer(Path(temporary))
        os.replace(temporary, path)
    finally:
        try:
            if os.path.exists(temporary):
                os.unlink(temporary)
        except OSError:
            pass


def _atomic_write_text(path: Path, text: str) -> None:
    def write(temporary: Path) -> None:
        with temporary.open("w", encoding="utf-8", newline="\n") as handle:
            handle.write(text)
            handle.flush()
            os.fsync(handle.fileno())

    _atomic_write_bytes(path, write)


def _default_training_stats() -> dict[str, Any]:
    return {
        "total_training_samples": 0,
        "train_calls": 0,
        "last_train_loss": None,
        "last_replay_loss": None,
        "last_replay_loss_before": None,
        "last_expansion_suggested": False,
    }


def _normalize_training_stats(raw: Any) -> dict[str, Any]:
    stats = _default_training_stats()
    if not isinstance(raw, dict):
        return stats
    try:
        total = int(raw.get("total_training_samples", 0) or 0)
        calls = int(raw.get("train_calls", 0) or 0)
    except (TypeError, ValueError):
        return stats
    stats["total_training_samples"] = max(0, total)
    stats["train_calls"] = max(0, calls)
    for key in ("last_train_loss", "last_replay_loss", "last_replay_loss_before"):
        value = raw.get(key)
        if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(float(value)):
            stats[key] = float(value)
    stats["last_expansion_suggested"] = bool(raw.get("last_expansion_suggested", False))
    return stats


class NeuralCortex:
    """Thread-safe owner of the model, weights, snapshots and replay buffer."""

    def __init__(
        self,
        cortex_dir: str | os.PathLike[str],
        *,
        seed: int = 20260220,
        expansion_sample_threshold: int = DEFAULT_EXPANSION_SAMPLE_THRESHOLD,
        replay_loss_threshold: float = DEFAULT_REPLAY_LOSS_THRESHOLD,
        loss_rebound_ratio: float = DEFAULT_LOSS_REBOUND_RATIO,
        branch_active_threshold: float = DEFAULT_BRANCH_ACTIVE_THRESHOLD,
    ):
        self.cortex_dir = Path(cortex_dir).expanduser().resolve()
        self.weights_file = self.cortex_dir / "neural_weights.pt"
        self.snapshots_dir = self.cortex_dir / "neural_snapshots"
        self.replay_file = self.cortex_dir / "neural_replay.jsonl"
        self.state_file = self.cortex_dir / "neural_state.json"
        self.seed = int(seed)
        self.expansion_sample_threshold = max(1, int(expansion_sample_threshold))
        self.replay_loss_threshold = max(0.0, float(replay_loss_threshold))
        self.loss_rebound_ratio = max(0.0, float(loss_rebound_ratio))
        self.branch_active_threshold = min(1.0, max(0.0, float(branch_active_threshold)))
        self._lock = threading.RLock()

        torch.manual_seed(self.seed)
        self.model = ExpandableMicroMoE().cpu()
        self.model.eval()
        self.weights_version = 0
        self.trained = False
        self.branch_meta: list[dict[str, Any]] = []
        self.training_stats = _default_training_stats()
        self.model_loaded = True
        self.load_error = ""
        self._load_current()

    # -------------------------------------------------------------- lifecycle

    def _is_cold_start(self) -> bool:
        # An expansion alone can make weights_version > 0 before any learning
        # happened. The trained flag keeps that topology-only version protected.
        return self.weights_version == 0 or not self.trained

    @staticmethod
    def _parse_arch(arch: Any) -> tuple[list[dict[str, Any]], float]:
        if not isinstance(arch, dict):
            raise RuntimeError("checkpoint arch metadata is missing or invalid")
        try:
            input_dim = int(arch.get("input_dim", -1))
            trunk_hidden = [int(width) for width in arch.get("trunk_hidden", [])]
            branch_hidden = int(arch.get("branch_hidden", -1))
            max_branches = int(arch.get("max_branches", -1))
            trunk_lr_scale = float(arch.get("trunk_lr_scale", 1.0))
        except (TypeError, ValueError) as exc:
            raise RuntimeError("checkpoint arch metadata has invalid numeric fields") from exc
        if input_dim != FEATURE_DIM:
            raise RuntimeError(f"checkpoint input_dim {input_dim} does not match {FEATURE_DIM}")
        if trunk_hidden != [HIDDEN_1, HIDDEN_2]:
            raise RuntimeError(f"unsupported trunk_hidden in checkpoint: {trunk_hidden}")
        if branch_hidden != BRANCH_HIDDEN:
            raise RuntimeError(f"unsupported branch_hidden in checkpoint: {branch_hidden}")
        if max_branches != MAX_BRANCHES:
            raise RuntimeError(f"unsupported max_branches in checkpoint: {max_branches}")
        if not math.isfinite(trunk_lr_scale) or trunk_lr_scale < 0 or trunk_lr_scale > 1:
            raise RuntimeError("checkpoint trunk_lr_scale is invalid")
        raw_branches = arch.get("branches", [])
        if not isinstance(raw_branches, list) or len(raw_branches) > max_branches:
            raise RuntimeError("checkpoint branches metadata is invalid")
        branch_meta: list[dict[str, Any]] = []
        seen: set[str] = set()
        for index, raw in enumerate(raw_branches):
            if not isinstance(raw, dict):
                raise RuntimeError(f"checkpoint branches[{index}] is not an object")
            identifier = raw.get("id")
            if not isinstance(identifier, str) or not identifier.strip() or identifier in seen:
                raise RuntimeError(f"checkpoint branches[{index}] has an invalid id")
            seen.add(identifier)
            try:
                created_at = float(raw.get("created_at"))
                last_active_at = float(raw.get("last_active_at"))
                avg_gate_weight = float(raw.get("avg_gate_weight", 0.0))
            except (TypeError, ValueError) as exc:
                raise RuntimeError(f"checkpoint branches[{index}] has invalid stats") from exc
            if (
                not math.isfinite(created_at)
                or not math.isfinite(last_active_at)
                or not math.isfinite(avg_gate_weight)
                or avg_gate_weight < 0
                or avg_gate_weight > 1
            ):
                raise RuntimeError(f"checkpoint branches[{index}] has invalid stats")
            branch_meta.append(
                {
                    "id": identifier,
                    "created_at": int(created_at),
                    "last_active_at": int(last_active_at),
                    "avg_gate_weight": round(avg_gate_weight, 12),
                }
            )
        return branch_meta, trunk_lr_scale

    def _load_checkpoint(
        self, path: Path
    ) -> tuple[dict[str, Any], ExpandableMicroMoE, dict[str, Any]]:
        payload = torch.load(path, map_location="cpu", weights_only=True)
        if not isinstance(payload, dict):
            raise RuntimeError("checkpoint root is not a dictionary")
        if int(payload.get("feature_dim", -1)) != FEATURE_DIM:
            raise RuntimeError(
                f"checkpoint feature_dim {payload.get('feature_dim')} does not match {FEATURE_DIM}"
            )
        version = payload.get("weights_version", payload.get("version"))
        if isinstance(version, bool) or not isinstance(version, int) or version < 0:
            raise RuntimeError("checkpoint has an invalid weights_version")
        state_dict = payload.get("state_dict")
        if not isinstance(state_dict, dict):
            raise RuntimeError("checkpoint has no state_dict")

        arch = payload.get("arch")
        if arch is None:
            # Compatibility with early v2.0 step-one trunk-only checkpoints.
            model = ExpandableMicroMoE().cpu()
            remapped: dict[str, Any] = {}
            for key, value in state_dict.items():
                if key.startswith("net."):
                    remapped[f"trunk.{key[4:]}"] = value
                elif key.startswith("trunk."):
                    remapped[key] = value
                else:
                    raise RuntimeError(f"unexpected legacy state_dict key: {key}")
            model.load_state_dict(remapped)
            branch_meta: list[dict[str, Any]] = []
            model.trunk_lr_scale = 1.0
        else:
            branch_meta, trunk_lr_scale = self._parse_arch(arch)
            model = ExpandableMicroMoE(branch_count=len(branch_meta)).cpu()
            model.trunk_lr_scale = trunk_lr_scale
            model.load_state_dict(state_dict)
        model.eval()

        raw_trained = payload.get("trained", version > 0)
        trained = bool(raw_trained)
        info = {
            "version": int(version),
            "branch_meta": branch_meta,
            "trunk_lr_scale": float(model.trunk_lr_scale),
            "trained": trained,
            "training_stats": _normalize_training_stats(payload.get("training_stats")),
            "metrics": copy.deepcopy(payload.get("metrics") or {}),
        }
        return payload, model, info

    def _load_current(self) -> None:
        if not self.weights_file.exists():
            return
        try:
            _payload, model, info = self._load_checkpoint(self.weights_file)
        except Exception as exc:  # A corrupt optional service must not be overwritten.
            self.model_loaded = False
            self.load_error = str(exc)
            LOGGER.error("failed to load %s: %s", self.weights_file, exc)
            return
        self.model = model
        self.weights_version = info["version"]
        self.branch_meta = info["branch_meta"]
        self.trained = info["trained"]
        self.training_stats = info["training_stats"]
        self._merge_branch_activity_from_state()

    def _merge_branch_activity_from_state(self) -> None:
        """Load recent EMA/last_active values persisted by inference/training."""
        if not self.state_file.exists() or not self.branch_meta:
            return
        try:
            saved = json.loads(self.state_file.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return
        if not isinstance(saved, dict):
            return
        if saved.get("weights_version") != self.weights_version:
            return
        saved_branches = saved.get("branches")
        if not isinstance(saved_branches, list):
            return
        by_id = {
            row.get("id"): row
            for row in saved_branches
            if isinstance(row, dict) and isinstance(row.get("id"), str)
        }
        for meta in self.branch_meta:
            row = by_id.get(meta.get("id"))
            if not row:
                continue
            try:
                avg = float(row.get("avg_gate_weight", meta.get("avg_gate_weight", 0.0)))
                last_active = float(row.get("last_active_at", meta.get("last_active_at", 0)))
            except (TypeError, ValueError):
                continue
            if math.isfinite(avg) and 0 <= avg <= 1:
                meta["avg_gate_weight"] = round(avg, 12)
            if math.isfinite(last_active) and last_active > 0:
                meta["last_active_at"] = int(last_active)

    def _require_loaded(self) -> None:
        if not self.model_loaded:
            raise ModelUnavailableError(
                f"model checkpoint could not be loaded: {self.load_error or 'unknown error'}"
            )

    def health(self) -> dict[str, Any]:
        with self._lock:
            status = "ok" if self.model_loaded else "degraded"
            result: dict[str, Any] = {
                "ok": self.model_loaded,
                "status": status,
                "model_loaded": self.model_loaded,
                "weights_version": self.weights_version,
                "cold_start": self._is_cold_start(),
                "trained": self.trained,
                "branch_count": self.model.branch_count,
                "max_branches": self.model.max_branches,
                "branches": copy.deepcopy(self.branch_meta),
                "branch_active_threshold": self.branch_active_threshold,
                "feature_dim": FEATURE_DIM,
                "cortex_dir": str(self.cortex_dir),
            }
            if self.load_error:
                result["error"] = self.load_error
            return result

    # --------------------------------------------------------------- inference

    def _update_branch_activity(
        self,
        branch_meta: list[dict[str, Any]],
        gate_weights: torch.Tensor | None,
        now: float | None = None,
        threshold: float | None = None,
    ) -> bool:
        if gate_weights is None or not branch_meta:
            return False
        means = gate_weights.detach().mean(dim=0).cpu().tolist()
        timestamp = int(now if now is not None else time.time())
        active_threshold = (
            self.branch_active_threshold if threshold is None else max(0.0, float(threshold))
        )
        changed = False
        for index, meta in enumerate(branch_meta):
            if index + 1 >= len(means):
                break
            mean_weight = max(0.0, float(means[index + 1]))
            previous = float(meta.get("avg_gate_weight", 0.0))
            updated = round(
                (1 - GATE_EMA_ALPHA) * previous + GATE_EMA_ALPHA * mean_weight, 12
            )
            if updated != previous:
                meta["avg_gate_weight"] = updated
                changed = True
            if mean_weight >= active_threshold and meta.get("last_active_at") != timestamp:
                meta["last_active_at"] = timestamp
                changed = True
        return changed

    def rerank(self, payload: Any) -> dict[str, Any]:
        with self._lock:
            self._require_loaded()
            candidates = validate_rerank_request(payload)
            cold_start = self._is_cold_start()
            if not candidates:
                return {
                    "ok": True,
                    "scores": [],
                    "weights_version": self.weights_version,
                    "cold_start": cold_start,
                    "branch_count": self.model.branch_count,
                }
            features = torch.tensor(
                [vector for _, vector in candidates],
                dtype=torch.float32,
                device="cpu",
            )
            with torch.inference_mode():
                scores = torch.sigmoid(self.model(features)).cpu().tolist()
                gate_weights = self.model.gate_weights(features)
            changed_activity = self._update_branch_activity(self.branch_meta, gate_weights)
            if changed_activity:
                self._write_state_file()
            scored = [
                {"id": candidates[index][0], "neural_score": float(score)}
                for index, score in enumerate(scores)
            ]
            # Stable neural ordering: higher score first, input order breaks ties.
            scored.sort(key=lambda item: -item["neural_score"])
            return {
                "ok": True,
                "scores": scored,
                "weights_version": self.weights_version,
                "cold_start": cold_start,
                "branch_count": self.model.branch_count,
            }

    def rem_dream(self, payload: Any) -> dict[str, Any]:
        """Create reproducible cross-time latent collisions for REM dreaming."""
        request = validate_rem_dream_request(payload)
        with self._lock:
            self._require_loaded()
            seed_used = (
                request["seed"]
                if request["seed"] is not None
                else secrets.randbelow(2**31)
            )
            cold_start = self._is_cold_start()
            result: dict[str, Any] = {
                "ok": True,
                "weights_version": self.weights_version,
                "cold_start": cold_start,
                "seed_used": int(seed_used),
                "branch_count": self.model.branch_count,
                "active_branches": [],
                "pairs": [],
            }
            seeds = request["seeds"]
            candidates = request["candidates"]
            if cold_start or not seeds or len(candidates) < 2:
                return result

            seed_tensor = torch.tensor(
                [seed["features"] for seed in seeds], dtype=torch.float32
            )
            candidate_tensor = torch.tensor(
                [candidate["features"] for candidate in candidates], dtype=torch.float32
            )
            with torch.inference_mode():
                seed_repr = self.model.forward_with_hidden(seed_tensor)
                candidate_repr = self.model.forward_with_hidden(candidate_tensor)
            seed_hidden = seed_repr["trunk_hidden"].cpu().tolist()
            candidate_hidden = candidate_repr["trunk_hidden"].cpu().tolist()
            seed_latents = [_unit_vector(vector) for vector in seed_hidden]
            candidate_latents = [_unit_vector(vector) for vector in candidate_hidden]
            seed_gates = (
                seed_repr["gate_weights"].cpu().tolist()
                if seed_repr["gate_weights"] is not None
                else None
            )
            candidate_gates = (
                candidate_repr["gate_weights"].cpu().tolist()
                if candidate_repr["gate_weights"] is not None
                else None
            )
            # User-confirmed contract: raw cosine uses only the 192-dimensional
            # memory-vector slice, never scalar metadata or the query vector.
            seed_raw = [
                seed["features"][RAW_VECTOR_START:RAW_VECTOR_END] for seed in seeds
            ]
            candidate_raw = [
                candidate["features"][RAW_VECTOR_START:RAW_VECTOR_END]
                for candidate in candidates
            ]
            route_names = ["trunk"] + [str(meta["id"]) for meta in self.branch_meta]
            rng = random.Random(seed_used)
            used_ids = {seed["id"] for seed in seeds}
            active_branches: set[str] = set()

            for seed_index, seed in enumerate(seeds):
                if len(result["pairs"]) >= request["max_pairs"]:
                    break
                if seed["id"] in used_ids - {seed["id"]}:
                    continue
                available = [
                    index
                    for index, candidate in enumerate(candidates)
                    if candidate["id"] not in used_ids
                ]
                if len(available) < 2:
                    continue

                # Prefer anchors that are far in raw memory space (surprising),
                # with a mild bonus for candidates routed to a similar gate.
                anchor_weights: list[float] = []
                for candidate_index in available:
                    raw_sim = _cosine(seed_raw[seed_index], candidate_raw[candidate_index])
                    surprise = max(0.05, 1.0 - max(-1.0, min(1.0, raw_sim)))
                    weight = surprise * surprise
                    if seed_gates is not None and candidate_gates is not None:
                        gate_similarity = _dot(
                            seed_gates[seed_index], candidate_gates[candidate_index]
                        )
                        weight *= 1.0 + max(0.0, gate_similarity)
                    anchor_weights.append(max(weight, 1e-9))
                draw = rng.random() * sum(anchor_weights)
                cumulative = 0.0
                anchor_index = available[-1]
                for candidate_index, weight in zip(available, anchor_weights):
                    cumulative += weight
                    if draw <= cumulative:
                        anchor_index = candidate_index
                        break

                collision_pool = [
                    index for index in available if index != anchor_index
                ]
                if not collision_pool:
                    continue
                latent_dimension = len(seed_latents[seed_index])
                noise = [
                    rng.gauss(0.0, 1.0) * request["noise_scale"]
                    for _ in range(latent_dimension)
                ]
                mixed = _unit_vector(
                    [
                        request["alpha"] * seed_latents[seed_index][dimension]
                        + (1.0 - request["alpha"])
                        * candidate_latents[anchor_index][dimension]
                        + noise[dimension]
                        for dimension in range(latent_dimension)
                    ]
                )
                best: tuple[float, int, float, float] | None = None
                for candidate_index in collision_pool:
                    latent_similarity = _dot(
                        mixed, candidate_latents[candidate_index]
                    )
                    raw_similarity = _cosine(
                        seed_raw[seed_index], candidate_raw[candidate_index]
                    )
                    score = latent_similarity - (
                        REM_RAW_SIMILARITY_PENALTY * max(0.0, raw_similarity)
                    )
                    if best is None or score > best[0]:
                        best = (
                            score,
                            candidate_index,
                            latent_similarity,
                            raw_similarity,
                        )
                if best is None:
                    continue
                _, collided_index, latent_similarity, raw_similarity = best
                gate_payload: dict[str, float] | None = None
                dominant_branch: str | None = None
                if (
                    seed_gates is not None
                    and candidate_gates is not None
                    and len(route_names) == len(seed_gates[0])
                ):
                    mean_gate = [
                        (
                            seed_gates[seed_index][route]
                            + candidate_gates[anchor_index][route]
                            + candidate_gates[collided_index][route]
                        )
                        / 3.0
                        for route in range(len(route_names))
                    ]
                    gate_total = sum(mean_gate) or 1.0
                    normalized_gate = [max(0.0, value) / gate_total for value in mean_gate]
                    gate_payload = {
                        route_names[route]: round(normalized_gate[route], 6)
                        for route in range(len(route_names))
                    }
                    winner = max(
                        range(len(route_names)), key=lambda route: normalized_gate[route]
                    )
                    dominant_branch = route_names[winner]
                    if dominant_branch != "trunk":
                        active_branches.add(dominant_branch)
                seed_id = seed["id"]
                anchor_id = candidates[anchor_index]["id"]
                collided_id = candidates[collided_index]["id"]
                result["pairs"].append(
                    {
                        "seed_id": seed_id,
                        "anchor_id": anchor_id,
                        "collided_id": collided_id,
                        "latent_similarity": round(float(latent_similarity), 6),
                        "raw_cosine_similarity": round(float(raw_similarity), 6),
                        "dominant_branch": dominant_branch,
                        "gate_weights": gate_payload,
                    }
                )
                used_ids.update({seed_id, anchor_id, collided_id})

            result["active_branches"] = sorted(active_branches)
            return result

    # ------------------------------------------------------------ persistence

    def _arch_payload(
        self, model: ExpandableMicroMoE, branch_meta: list[dict[str, Any]]
    ) -> dict[str, Any]:
        if len(branch_meta) != model.branch_count:
            raise RuntimeError("branch metadata does not match model topology")
        return {
            "input_dim": model.input_dim,
            "trunk_hidden": list(model.trunk_hidden),
            "branch_hidden": model.branch_hidden,
            "max_branches": model.max_branches,
            "branches": copy.deepcopy(branch_meta),
            "trunk_lr_scale": float(model.trunk_lr_scale),
        }

    def _checkpoint_payload(
        self,
        version: int,
        model: ExpandableMicroMoE,
        *,
        branch_meta: list[dict[str, Any]] | None = None,
        trained: bool | None = None,
        training_stats: dict[str, Any] | None = None,
        metrics: dict[str, Any] | None = None,
        replay: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        meta = copy.deepcopy(self.branch_meta if branch_meta is None else branch_meta)
        stats = copy.deepcopy(self.training_stats if training_stats is None else training_stats)
        trained_flag = self.trained if trained is None else bool(trained)
        state_dict = {
            key: value.detach().cpu().clone() for key, value in model.state_dict().items()
        }
        payload: dict[str, Any] = {
            "format_version": 2,
            "version": int(version),
            "weights_version": int(version),
            "feature_dim": FEATURE_DIM,
            "arch": self._arch_payload(model, meta),
            "trained": trained_flag,
            "training_stats": stats,
            "state_dict": state_dict,
            "created_at": time.time(),
            "metrics": copy.deepcopy(metrics or {}),
        }
        if replay is not None:
            payload["replay"] = copy.deepcopy(replay)
        return payload

    def _save_checkpoint(self, path: Path, payload: dict[str, Any]) -> None:
        def write(temporary: Path) -> None:
            torch.save(payload, str(temporary))

        _atomic_write_bytes(path, write)

    def _snapshot_path(self, version: int) -> Path:
        return self.snapshots_dir / f"neural_weights_v{version}.pt"

    def _snapshot_versions(self) -> list[int]:
        if not self.snapshots_dir.exists():
            return []
        versions: list[int] = []
        for entry in self.snapshots_dir.iterdir():
            if not entry.is_file():
                continue
            match = SNAPSHOT_RE.match(entry.name)
            if match:
                versions.append(int(match.group(1)))
        return sorted(versions)

    def _write_state_file(self, previous_version: int | None = None) -> None:
        payload: dict[str, Any] = {
            "format_version": 2,
            "feature_dim": FEATURE_DIM,
            "weights_version": self.weights_version,
            "version": self.weights_version,
            "cold_start": self._is_cold_start(),
            "trained": self.trained,
            "branch_count": self.model.branch_count,
            "max_branches": self.model.max_branches,
            "branches": copy.deepcopy(self.branch_meta),
            "total_training_samples": int(self.training_stats.get("total_training_samples", 0)),
            "updated_at": time.time(),
            "snapshots": self._snapshot_versions(),
        }
        if previous_version is not None:
            payload["previous_version"] = previous_version
        try:
            _atomic_write_text(
                self.state_file,
                json.dumps(payload, ensure_ascii=False, indent=2) + "\n",
            )
        except OSError as exc:
            LOGGER.warning("failed to write neural_state.json: %s", exc)

    # --------------------------------------------------------------- replay

    def _read_replay(self) -> list[dict[str, Any]]:
        if not self.replay_file.exists():
            return []
        records: list[dict[str, Any]] = []
        try:
            with self.replay_file.open("r", encoding="utf-8") as handle:
                for line in handle:
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        row = json.loads(line)
                        features = validate_features(row.get("features"))
                        label = row.get("label")
                        if isinstance(label, bool) or label not in (0, 1):
                            continue
                        weight = _finite_number(row.get("weight", 1.0), "weight")
                        if weight < 0 or weight > 10:
                            continue
                        records.append(
                            {
                                "features": features,
                                "label": int(label),
                                "weight": float(weight),
                                "created_at": float(row.get("created_at", 0) or 0),
                            }
                        )
                    except (ValueError, TypeError, CortexInputError):
                        continue
        except OSError as exc:
            LOGGER.warning("failed to read replay file: %s", exc)
            return []
        return records

    def _write_replay(self, records: Iterable[dict[str, Any]]) -> None:
        text = "".join(
            json.dumps(record, ensure_ascii=False, separators=(",", ":")) + "\n"
            for record in records
        )
        _atomic_write_text(self.replay_file, text)

    @staticmethod
    def _rank_for_replay(record: dict[str, Any]) -> tuple[float, float]:
        return (float(record.get("weight", 0)), float(record.get("created_at", 0)))

    @classmethod
    def _prune_replay(cls, records: Iterable[dict[str, Any]]) -> list[dict[str, Any]]:
        kept: list[dict[str, Any]] = []
        for label in (0, 1):
            pool = [record for record in records if int(record["label"]) == label]
            pool.sort(key=cls._rank_for_replay, reverse=True)
            kept.extend(pool[:REPLAY_PER_CLASS])
        kept.sort(key=cls._rank_for_replay, reverse=True)
        return kept

    @classmethod
    def _select_replay(cls, history: list[dict[str, Any]]) -> list[dict[str, Any]]:
        # Class-balanced, highest-weight historical samples. This is deliberately
        # small so newly reconsolidated evidence remains the training signal.
        per_class = max(1, REPLAY_LIMIT // 2)
        selected: list[dict[str, Any]] = []
        for label in (0, 1):
            pool = [record for record in history if int(record["label"]) == label]
            pool.sort(key=cls._rank_for_replay, reverse=True)
            selected.extend(
                {
                    "features": list(record["features"]),
                    "label": int(record["label"]),
                    "weight": float(record["weight"]),
                }
                for record in pool[:per_class]
            )
        return selected

    # -------------------------------------------------------------- topology

    def _next_branch_id(self) -> str:
        used = {str(meta.get("id")) for meta in self.branch_meta}
        number = 1
        while f"b{number}" in used:
            number += 1
        return f"b{number}"

    def _new_branch_meta(self, branch_id: str) -> dict[str, Any]:
        now = int(time.time())
        return {
            "id": branch_id,
            "created_at": now,
            "last_active_at": now,
            "avg_gate_weight": 0.0,
        }

    def expand_branch(self, name: str | None = None, freeze_trunk: bool = False) -> dict[str, Any]:
        with self._lock:
            self._require_loaded()
            if name is not None:
                if not isinstance(name, str) or not name.strip():
                    raise CortexInputError("branch name must be a non-empty string")
                name = name.strip()
                if len(name) > 64:
                    raise CortexInputError("branch name must be at most 64 characters")
            if not isinstance(freeze_trunk, bool):
                raise CortexInputError("freeze_trunk must be a boolean")
            if self.model.branch_count >= self.model.max_branches:
                raise BranchLimitError(
                    f"branch limit reached: {self.model.max_branches} branches already exist"
                )
            branch_id = name or self._next_branch_id()
            if any(meta.get("id") == branch_id for meta in self.branch_meta):
                raise CortexInputError(f"branch id already exists: {branch_id}")

            candidate = copy.deepcopy(self.model).cpu()
            candidate.expand_branch(branch_id, freeze_trunk=freeze_trunk)
            new_meta = copy.deepcopy(self.branch_meta)
            new_meta.append(self._new_branch_meta(branch_id))
            previous_version = self.weights_version
            new_version = previous_version + 1
            replay_history = self._read_replay()
            old_payload = self._checkpoint_payload(
                previous_version, self.model, replay=replay_history
            )
            new_payload = self._checkpoint_payload(
                new_version,
                candidate,
                branch_meta=new_meta,
                metrics={"operation": "expand", "branch_id": branch_id},
                replay=replay_history,
            )
            self._save_checkpoint(self._snapshot_path(previous_version), old_payload)
            self._save_checkpoint(self.weights_file, new_payload)
            self.model = candidate
            self.branch_meta = new_meta
            self.weights_version = new_version
            self._write_state_file(previous_version=previous_version)
            return {
                "ok": True,
                "weights_version": new_version,
                "previous_version": previous_version,
                "branch_id": branch_id,
                "branch_count": self.model.branch_count,
                "max_branches": self.model.max_branches,
                "cold_start": self._is_cold_start(),
                "freeze_trunk": freeze_trunk,
                "trunk_lr_scale": float(self.model.trunk_lr_scale),
            }

    def prune_branch(
        self, branch_id: Any, min_inactive_seconds: Any = None
    ) -> dict[str, Any]:
        with self._lock:
            self._require_loaded()
            if not isinstance(branch_id, str) or not branch_id.strip():
                raise CortexInputError("branch_id must be a non-empty string")
            branch_id = branch_id.strip()
            inactivity_guard: float | None = None
            if min_inactive_seconds is not None:
                inactivity_guard = _finite_number(min_inactive_seconds, "min_inactive_seconds")
                if inactivity_guard < 0:
                    raise CortexInputError("min_inactive_seconds must be non-negative")
            index = next(
                (
                    offset
                    for offset, meta in enumerate(self.branch_meta)
                    if meta.get("id") == branch_id
                ),
                -1,
            )
            if index < 0:
                raise BranchNotFoundError(f"branch not found: {branch_id}")
            if inactivity_guard is not None:
                inactive_for = time.time() - float(self.branch_meta[index].get("last_active_at", 0))
                if inactive_for < inactivity_guard:
                    raise BranchStillActiveError(
                        f"branch {branch_id} was active {inactive_for:.1f}s ago"
                    )

            candidate = copy.deepcopy(self.model).cpu()
            candidate.prune_branch(index)
            new_meta = copy.deepcopy(self.branch_meta)
            new_meta.pop(index)
            previous_version = self.weights_version
            new_version = previous_version + 1
            replay_history = self._read_replay()
            old_payload = self._checkpoint_payload(
                previous_version, self.model, replay=replay_history
            )
            new_payload = self._checkpoint_payload(
                new_version,
                candidate,
                branch_meta=new_meta,
                metrics={"operation": "prune", "branch_id": branch_id},
                replay=replay_history,
            )
            self._save_checkpoint(self._snapshot_path(previous_version), old_payload)
            self._save_checkpoint(self.weights_file, new_payload)
            self.model = candidate
            self.branch_meta = new_meta
            self.weights_version = new_version
            self._write_state_file(previous_version=previous_version)
            return {
                "ok": True,
                "weights_version": new_version,
                "previous_version": previous_version,
                "branch_id": branch_id,
                "branch_count": self.model.branch_count,
                "max_branches": self.model.max_branches,
                "cold_start": self._is_cold_start(),
            }

    # ---------------------------------------------------------------- training

    def _parameter_groups(self, model: ExpandableMicroMoE) -> list[dict[str, Any]]:
        trunk_parameters = list(model.trunk.parameters())
        other_parameters = [
            parameter
            for name, parameter in model.named_parameters()
            if not name.startswith("trunk.")
        ]
        groups: list[dict[str, Any]] = [
            {
                "params": trunk_parameters,
                "lr": LEARNING_RATE * float(model.trunk_lr_scale),
            }
        ]
        if other_parameters:
            groups.append({"params": other_parameters, "lr": LEARNING_RATE})
        return groups

    def _dataset_loss(
        self, model: ExpandableMicroMoE, samples: list[dict[str, Any]]
    ) -> float | None:
        if not samples:
            return None
        features = torch.tensor(
            [sample["features"] for sample in samples], dtype=torch.float32
        )
        labels = torch.tensor(
            [float(sample["label"]) for sample in samples], dtype=torch.float32
        )
        weights = torch.tensor(
            [max(0.0, float(sample["weight"])) for sample in samples],
            dtype=torch.float32,
        )
        with torch.inference_mode():
            logits = model(features)
            losses = F.binary_cross_entropy_with_logits(logits, labels, reduction="none")
            value = (losses * weights).sum() / weights.sum().clamp_min(1e-8)
            if not torch.isfinite(value):
                raise RuntimeError("dataset loss is non-finite")
            return float(value.detach().cpu().item())

    def train(self, payload: Any) -> dict[str, Any]:
        new_samples = validate_train_request(payload)
        allow_auto_expand = bool(payload.get("allow_auto_expand", False))
        with self._lock:
            self._require_loaded()
            history = self._read_replay()
            replay_samples = self._select_replay(history)
            training = new_samples + replay_samples

            features = torch.tensor(
                [sample["features"] for sample in training], dtype=torch.float32
            )
            labels = torch.tensor(
                [float(sample["label"]) for sample in training], dtype=torch.float32
            )
            weights = torch.tensor(
                [max(0.0, float(sample["weight"])) for sample in training],
                dtype=torch.float32,
            )
            if float(weights.sum()) <= 0:
                raise CortexInputError("the sum of sample weights must be greater than zero")

            replay_loss_before = self._dataset_loss(self.model, replay_samples)
            candidate = copy.deepcopy(self.model).cpu()
            candidate.train()
            torch.manual_seed(self.seed + self.weights_version + 1)
            optimizer = torch.optim.AdamW(
                self._parameter_groups(candidate), weight_decay=WEIGHT_DECAY
            )
            count = len(training)
            last_loss = 0.0
            for _epoch in range(TRAIN_EPOCHS):
                order = torch.randperm(count).tolist()
                for start in range(0, count, TRAIN_BATCH_SIZE):
                    batch_indices = order[start : start + TRAIN_BATCH_SIZE]
                    batch_features = features[batch_indices]
                    batch_labels = labels[batch_indices]
                    batch_weights = weights[batch_indices]
                    optimizer.zero_grad(set_to_none=True)
                    logits = candidate(batch_features)
                    losses = F.binary_cross_entropy_with_logits(
                        logits, batch_labels, reduction="none"
                    )
                    loss = (losses * batch_weights).sum() / batch_weights.sum().clamp_min(
                        1e-8
                    )
                    if not torch.isfinite(loss):
                        raise RuntimeError("training produced a non-finite loss")
                    loss.backward()
                    optimizer.step()
                    last_loss = float(loss.detach().cpu().item())
            candidate.eval()
            replay_loss_after = self._dataset_loss(candidate, replay_samples)

            candidate_meta = copy.deepcopy(self.branch_meta)
            with torch.inference_mode():
                candidate_gate = candidate.gate_weights(features)
            self._update_branch_activity(candidate_meta, candidate_gate)

            previous_version = self.weights_version
            new_version = previous_version + 1
            total_samples = (
                int(self.training_stats.get("total_training_samples", 0)) + len(new_samples)
            )
            high_replay_loss = (
                replay_loss_after is not None
                and replay_loss_after > self.replay_loss_threshold
            )
            rebound = (
                replay_loss_before is not None
                and replay_loss_after is not None
                and replay_loss_after
                > replay_loss_before * (1.0 + self.loss_rebound_ratio)
            )
            expansion_suggested = bool(
                total_samples >= self.expansion_sample_threshold
                and (high_replay_loss or rebound)
            )
            stats = {
                "total_training_samples": total_samples,
                "train_calls": int(self.training_stats.get("train_calls", 0)) + 1,
                "last_train_loss": round(last_loss, 8),
                "last_replay_loss": (
                    round(replay_loss_after, 8) if replay_loss_after is not None else None
                ),
                "last_replay_loss_before": (
                    round(replay_loss_before, 8) if replay_loss_before is not None else None
                ),
                "last_expansion_suggested": expansion_suggested,
            }
            metrics = {
                "operation": "train",
                "samples_received": len(new_samples),
                "replay_samples": len(replay_samples),
                "samples_used": len(training),
                "loss": round(last_loss, 8),
                "replay_loss_before": stats["last_replay_loss_before"],
                "replay_loss": stats["last_replay_loss"],
                "expansion_suggested": expansion_suggested,
            }
            pruned_replay = self._prune_replay(
                history
                + [
                    {
                        "features": list(sample["features"]),
                        "label": int(sample["label"]),
                        "weight": float(sample["weight"]),
                        "created_at": time.time(),
                    }
                    for sample in new_samples
                ]
            )
            old_payload = self._checkpoint_payload(
                previous_version, self.model, replay=history
            )
            new_payload = self._checkpoint_payload(
                new_version,
                candidate,
                branch_meta=candidate_meta,
                trained=True,
                training_stats=stats,
                metrics=metrics,
                replay=pruned_replay,
            )
            # Keep the previous weights/topology for rollback.
            self._save_checkpoint(self._snapshot_path(previous_version), old_payload)
            self._save_checkpoint(self.weights_file, new_payload)
            # Commit in-memory state only after both files are durable.
            self.model = candidate
            self.branch_meta = candidate_meta
            self.training_stats = stats
            self.trained = True
            self.weights_version = new_version

            try:
                self._write_replay(pruned_replay)
            except OSError as exc:
                LOGGER.warning("weights saved but replay buffer update failed: %s", exc)
            self._write_state_file(previous_version=previous_version)

            result: dict[str, Any] = {
                "ok": True,
                "weights_version": new_version,
                "trained_weights_version": new_version,
                "previous_version": previous_version,
                "cold_start": self._is_cold_start(),
                "branch_count": self.model.branch_count,
                "max_branches": self.model.max_branches,
                "samples_received": len(new_samples),
                "replay_samples": len(replay_samples),
                "samples_used": len(training),
                "loss": round(last_loss, 8),
                "replay_loss_before": stats["last_replay_loss_before"],
                "replay_loss": stats["last_replay_loss"],
                "total_training_samples": total_samples,
                "expansion_suggested": expansion_suggested,
                "auto_expanded": False,
                "auto_expanded_branch_id": None,
            }

            if (
                allow_auto_expand
                and expansion_suggested
                and self.model.branch_count < self.model.max_branches
            ):
                expanded = self.expand_branch()
                result["weights_version"] = expanded["weights_version"]
                result["branch_count"] = expanded["branch_count"]
                result["cold_start"] = expanded["cold_start"]
                result["auto_expanded"] = True
                result["auto_expanded_branch_id"] = expanded["branch_id"]
            return result

    def rollback(self) -> dict[str, Any]:
        with self._lock:
            self._require_loaded()
            versions = [
                version
                for version in self._snapshot_versions()
                if version < self.weights_version
            ]
            if not versions:
                raise RollbackUnavailableError("no previous weights snapshot is available")
            target_version = versions[-1]
            snapshot_path = self._snapshot_path(target_version)
            payload, restored, info = self._load_checkpoint(snapshot_path)
            if int(payload.get("weights_version", payload.get("version"))) != target_version:
                raise RuntimeError("snapshot version does not match its filename")
            previous_version = self.weights_version
            replay_records = payload.get("replay")
            if not isinstance(replay_records, list):
                replay_records = None
            roundtrip_payload = self._checkpoint_payload(
                target_version,
                restored,
                branch_meta=info["branch_meta"],
                trained=info["trained"],
                training_stats=info["training_stats"],
                metrics=info["metrics"],
                replay=replay_records,
            )
            # Write the restored checkpoint first. A failed write leaves memory
            # and the snapshot untouched.
            self._save_checkpoint(self.weights_file, roundtrip_payload)
            self.model = restored
            self.branch_meta = info["branch_meta"]
            self.training_stats = info["training_stats"]
            self.trained = info["trained"]
            self.weights_version = target_version
            if replay_records is not None:
                try:
                    self._write_replay(replay_records)
                except (OSError, TypeError, ValueError) as exc:
                    LOGGER.warning("restored weights but replay rollback failed: %s", exc)
            try:
                snapshot_path.unlink()
            except OSError as exc:
                LOGGER.warning("restored weights but could not consume snapshot: %s", exc)
            self._write_state_file(previous_version=previous_version)
            return {
                "ok": True,
                "weights_version": target_version,
                "rolled_back_from": previous_version,
                "cold_start": self._is_cold_start(),
                "branch_count": self.model.branch_count,
                "max_branches": self.model.max_branches,
            }
