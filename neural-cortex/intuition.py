"""Lightweight recurrent intuition model for affect, voice and instinct gating.

This module is deliberately independent from the recall model: it owns its own
weights, snapshots, replay buffer, version counter and latent state.  It shares
only the FastAPI process and the cortex runtime directory with model.py.
"""

from __future__ import annotations

import copy
import json
import math
import os
import re
import threading
import time
from pathlib import Path
from typing import Any, Iterable

import torch
import torch.nn.functional as F
from torch import nn

from model import (
    CortexInputError,
    ModelUnavailableError,
    RollbackUnavailableError,
    _atomic_write_bytes,
    _atomic_write_text,
)


TEXT_FEATURE_DIM = 192
SCALAR_FEATURE_DIM = 24
TURN_FEATURE_DIM = TEXT_FEATURE_DIM + SCALAR_FEATURE_DIM
HIDDEN_DIM = 64
INSTINCT_FEATURE_DIM = 192
AFFECT_KEYS = ("valence", "arousal", "curiosity", "sleepiness")
VOICE_KEYS = ("directness", "warmth", "playfulness", "mirroring")
DEFAULT_SLEEP_LATENT_DECAY = 0.35
DEFAULT_SLEEP_AFTERGLOW_WEIGHT = 0.2
INTUITION_REPLAY_LIMIT = 256
INTUITION_TRAIN_EPOCHS = 6
INTUITION_TRAIN_LR = 0.01
INTUITION_SEQUENCE_LIMIT = 16
SNAPSHOT_RE = re.compile(r"^intuition_weights_v(\d+)\.pt$")


def _number(value: Any, name: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise CortexInputError(f"{name} must be a finite number")
    result = float(value)
    if not math.isfinite(result):
        raise CortexInputError(f"{name} must be a finite number")
    return result


def _integer(value: Any, name: str) -> int:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise CortexInputError(f"{name} must be an integer")
    result = float(value)
    if not math.isfinite(result) or not result.is_integer():
        raise CortexInputError(f"{name} must be an integer")
    return int(result)


def _vector(value: Any, dim: int, name: str) -> list[float]:
    if not isinstance(value, list) or len(value) != dim:
        raise CortexInputError(f"{name} must be an array of {dim} numbers")
    return [_number(item, f"{name}[{index}]") for index, item in enumerate(value)]


def validate_step_request(payload: Any) -> dict[str, Any]:
    if not isinstance(payload, dict):
        raise CortexInputError("request body must be a JSON object")
    turn_features = _vector(payload.get("turn_features"), TURN_FEATURE_DIM, "turn_features")
    raw_instincts = payload.get("instincts", [])
    if raw_instincts is None:
        raw_instincts = []
    if not isinstance(raw_instincts, list):
        raise CortexInputError("instincts must be an array")
    if len(raw_instincts) > 64:
        raise CortexInputError("instincts must contain at most 64 items")
    instincts: list[dict[str, Any]] = []
    seen: set[str] = set()
    for index, raw in enumerate(raw_instincts):
        if not isinstance(raw, dict):
            raise CortexInputError(f"instincts[{index}] must be an object")
        identifier = raw.get("id")
        if not isinstance(identifier, str) or not identifier.strip():
            raise CortexInputError(f"instincts[{index}].id must be a non-empty string")
        if identifier in seen:
            raise CortexInputError(f"duplicate instinct id: {identifier}")
        seen.add(identifier)
        instincts.append(
            {
                "id": identifier,
                "features": _vector(
                    raw.get("features"), INSTINCT_FEATURE_DIM, f"instincts[{index}].features"
                ),
            }
        )
    dry_run = payload.get("dry_run", False)
    if not isinstance(dry_run, bool):
        raise CortexInputError("dry_run must be a boolean")
    return {"turn_features": turn_features, "instincts": instincts, "dry_run": dry_run}


def _validate_targets(raw: Any, index: int) -> dict[str, dict[str, float]]:
    result: dict[str, dict[str, float]] = {"affect": {}, "voice": {}}
    if raw is None:
        return result
    if not isinstance(raw, dict):
        raise CortexInputError(f"samples[{index}].targets must be an object")
    for section, keys in (("affect", AFFECT_KEYS), ("voice", VOICE_KEYS)):
        section_raw = raw.get(section)
        if section_raw is None:
            continue
        if not isinstance(section_raw, dict):
            raise CortexInputError(f"samples[{index}].targets.{section} must be an object")
        for key in keys:
            if key not in section_raw or section_raw[key] is None:
                continue
            value = _number(section_raw[key], f"samples[{index}].targets.{section}.{key}")
            low, high = (-1.0, 1.0) if (section == "affect" and key == "valence") else (0.0, 1.0)
            if value < low or value > high:
                raise CortexInputError(
                    f"samples[{index}].targets.{section}.{key} must be within [{low}, {high}]"
                )
            result[section][key] = value
    return result


def _validate_head_weights(raw: Any, index: int) -> dict[str, float]:
    weights = {"affect": 1.0, "voice": 1.0, "instinct": 1.0}
    if raw is None:
        return weights
    if not isinstance(raw, dict):
        raise CortexInputError(f"samples[{index}].head_weights must be an object")
    for key in weights:
        if key not in raw or raw[key] is None:
            continue
        value = _number(raw[key], f"samples[{index}].head_weights.{key}")
        if value < 0 or value > 10:
            raise CortexInputError(f"samples[{index}].head_weights.{key} must be within [0, 10]")
        weights[key] = value
    return weights


def _validate_target_weights(raw: Any, index: int) -> dict[str, dict[str, float]]:
    weights: dict[str, dict[str, float]] = {"affect": {}, "voice": {}}
    if raw is None:
        return weights
    if not isinstance(raw, dict):
        raise CortexInputError(f"samples[{index}].target_weights must be an object")
    for section, keys in (("affect", AFFECT_KEYS), ("voice", VOICE_KEYS)):
        section_raw = raw.get(section)
        if section_raw is None:
            continue
        if not isinstance(section_raw, dict):
            raise CortexInputError(f"samples[{index}].target_weights.{section} must be an object")
        for key in keys:
            if key not in section_raw or section_raw[key] is None:
                continue
            value = _number(section_raw[key], f"samples[{index}].target_weights.{section}.{key}")
            if value < 0 or value > 10:
                raise CortexInputError(
                    f"samples[{index}].target_weights.{section}.{key} must be within [0, 10]"
                )
            weights[section][key] = value
    return weights


def validate_train_request(payload: Any) -> list[dict[str, Any]]:
    if not isinstance(payload, dict):
        raise CortexInputError("request body must be a JSON object")
    raw_samples = payload.get("samples")
    if not isinstance(raw_samples, list) or not raw_samples:
        raise CortexInputError("samples must be a non-empty array")
    if len(raw_samples) > 256:
        raise CortexInputError("samples must contain at most 256 items")
    parsed: list[dict[str, Any]] = []
    for index, raw in enumerate(raw_samples):
        if not isinstance(raw, dict):
            raise CortexInputError(f"samples[{index}] must be an object")
        sample_id = raw.get("id")
        if sample_id is not None and (not isinstance(sample_id, str) or not sample_id.strip()):
            raise CortexInputError(f"samples[{index}].id must be a non-empty string")
        if sample_id is None:
            sample_id = f"intuition-sample-{index}-{time.time_ns()}"
        targets = _validate_targets(raw.get("targets"), index)
        head_weights = _validate_head_weights(raw.get("head_weights"), index)
        target_weights = _validate_target_weights(raw.get("target_weights"), index)
        raw_feedback = raw.get("instinct_feedback", [])
        if raw_feedback is None:
            raw_feedback = []
        if not isinstance(raw_feedback, list):
            raise CortexInputError(f"samples[{index}].instinct_feedback must be an array")
        if len(raw_feedback) > 32:
            raise CortexInputError(f"samples[{index}].instinct_feedback has too many items")
        feedback: list[dict[str, Any]] = []
        seen_ids: set[str] = set()
        for feedback_index, item in enumerate(raw_feedback):
            if not isinstance(item, dict):
                raise CortexInputError(
                    f"samples[{index}].instinct_feedback[{feedback_index}] must be an object"
                )
            identifier = item.get("id")
            if not isinstance(identifier, str) or not identifier.strip() or identifier in seen_ids:
                raise CortexInputError(
                    f"samples[{index}].instinct_feedback[{feedback_index}] has an invalid id"
                )
            seen_ids.add(identifier)
            label = _number(
                item.get("label"),
                f"samples[{index}].instinct_feedback[{feedback_index}].label",
            )
            if label < 0 or label > 1:
                raise CortexInputError("instinct feedback label must be within [0, 1]")
            weight = _number(
                item.get("weight", 1.0),
                f"samples[{index}].instinct_feedback[{feedback_index}].weight",
            )
            if weight < 0 or weight > 10:
                raise CortexInputError("instinct feedback weight must be within [0, 10]")
            feedback.append(
                {
                    "id": identifier,
                    "features": _vector(
                        item.get("features"),
                        INSTINCT_FEATURE_DIM,
                        f"samples[{index}].instinct_feedback[{feedback_index}].features",
                    ),
                    "label": label,
                    "weight": weight,
                }
            )
        if not targets["affect"] and not targets["voice"] and not feedback:
            raise CortexInputError(f"samples[{index}] has no observed supervision signal")
        created_at = _number(raw.get("created_at", time.time()), f"samples[{index}].created_at")
        observed_turn = _integer(raw.get("observed_turn", 0), f"samples[{index}].observed_turn")
        reaction_turn = _integer(raw.get("reaction_turn", 0), f"samples[{index}].reaction_turn")
        parsed.append(
            {
                "id": sample_id,
                "created_at": created_at,
                "session_id": str(raw.get("session_id") or ""),
                "observed_turn": observed_turn,
                "reaction_turn": reaction_turn,
                "turn_features": _vector(
                    raw.get("turn_features"), TURN_FEATURE_DIM, f"samples[{index}].turn_features"
                ),
                "targets": targets,
                "head_weights": head_weights,
                "target_weights": target_weights,
                "instinct_feedback": feedback,
            }
        )
    return parsed


def validate_sleep_request(payload: Any) -> dict[str, Any]:
    if payload is None:
        payload = {}
    if not isinstance(payload, dict):
        raise CortexInputError("request body must be a JSON object")
    decay = _number(payload.get("decay", DEFAULT_SLEEP_LATENT_DECAY), "decay")
    weight = _number(
        payload.get("afterglow_weight", DEFAULT_SLEEP_AFTERGLOW_WEIGHT), "afterglow_weight"
    )
    if decay < 0 or decay > 1:
        raise CortexInputError("decay must be within [0, 1]")
    if weight < 0 or weight > 1:
        raise CortexInputError("afterglow_weight must be within [0, 1]")
    vector = payload.get("rem_afterglow_vector")
    if vector is not None:
        vector = _vector(vector, TEXT_FEATURE_DIM, "rem_afterglow_vector")
    return {"decay": decay, "afterglow_weight": weight, "vector": vector}


class SubconsciousIntuitionNet(nn.Module):
    """A small GRU latent-state model with masked affect/voice/instinct heads."""

    def __init__(
        self,
        turn_feature_dim: int = TURN_FEATURE_DIM,
        hidden_dim: int = HIDDEN_DIM,
        instinct_dim: int = INSTINCT_FEATURE_DIM,
    ) -> None:
        super().__init__()
        self.turn_feature_dim = int(turn_feature_dim)
        self.hidden_dim = int(hidden_dim)
        self.instinct_dim = int(instinct_dim)
        self.input_proj = nn.Linear(self.turn_feature_dim, self.hidden_dim)
        self.gru = nn.GRUCell(self.hidden_dim, self.hidden_dim)
        self.affect_head = nn.Linear(self.hidden_dim, len(AFFECT_KEYS))
        self.voice_head = nn.Linear(self.hidden_dim, len(VOICE_KEYS))
        self.instinct_proj = nn.Linear(self.instinct_dim, 32)
        self.instinct_fuse = nn.Sequential(
            nn.Linear(self.hidden_dim + 32, 32),
            nn.ReLU(),
            nn.Linear(32, 1),
        )

    def project(self, turn_features: torch.Tensor) -> torch.Tensor:
        return torch.tanh(self.input_proj(turn_features))

    def advance(self, turn_features: torch.Tensor, hidden: torch.Tensor) -> torch.Tensor:
        return self.gru(self.project(turn_features), hidden)

    def affect_values(self, logits: torch.Tensor) -> torch.Tensor:
        return torch.stack(
            [
                torch.tanh(logits[..., 0]),
                torch.sigmoid(logits[..., 1]),
                torch.sigmoid(logits[..., 2]),
                torch.sigmoid(logits[..., 3]),
            ],
            dim=-1,
        )

    def voice_values(self, logits: torch.Tensor) -> torch.Tensor:
        return torch.sigmoid(logits)

    def head_logits(self, hidden: torch.Tensor) -> tuple[torch.Tensor, torch.Tensor]:
        return self.affect_head(hidden), self.voice_head(hidden)

    def instinct_logits(
        self, hidden: torch.Tensor, instinct_features: torch.Tensor
    ) -> torch.Tensor:
        if instinct_features.numel() == 0:
            return torch.empty(0, device=hidden.device, dtype=hidden.dtype)
        projected = F.relu(self.instinct_proj(instinct_features))
        repeated = hidden.reshape(1, -1).expand(instinct_features.shape[0], -1)
        return self.instinct_fuse(torch.cat([repeated, projected], dim=1)).squeeze(-1)

    def sleep_projection(self, afterglow_vector: torch.Tensor) -> torch.Tensor:
        padded = torch.cat(
            [
                afterglow_vector.reshape(1, TEXT_FEATURE_DIM),
                torch.zeros(1, SCALAR_FEATURE_DIM, dtype=afterglow_vector.dtype),
            ],
            dim=1,
        )
        return torch.tanh(self.input_proj(padded)).squeeze(0)


class IntuitionCortex:
    """Thread-safe owner of the isolated intuition checkpoint and latent state."""

    def __init__(
        self,
        cortex_dir: str | os.PathLike[str],
        *,
        seed: int = 20260221,
    ) -> None:
        self.cortex_dir = Path(cortex_dir).expanduser().resolve()
        self.weights_file = self.cortex_dir / "intuition_weights.pt"
        self.snapshots_dir = self.cortex_dir / "intuition_snapshots"
        self.replay_file = self.cortex_dir / "intuition_replay.jsonl"
        self.state_file = self.cortex_dir / "intuition_state.json"
        self.seed = int(seed)
        self._lock = threading.RLock()
        self.model_loaded = True
        self.load_error = ""
        self.weights_version = 0
        self.trained = False
        self.training_stats: dict[str, Any] = {
            "total_training_samples": 0,
            "train_calls": 0,
            "last_train_loss": None,
            "last_replay_loss": None,
            "last_replay_loss_before": None,
        }
        self.latent_updated_at = 0
        self.steps = 0
        self.sleeps = 0
        self.latent = torch.zeros(HIDDEN_DIM)

        rng_state = torch.random.get_rng_state()
        try:
            torch.manual_seed(self.seed)
            self.model = SubconsciousIntuitionNet().cpu()
        finally:
            # Never perturb the recall model's deterministic RNG stream.
            torch.random.set_rng_state(rng_state)
        self.model.eval()
        self._load_latent()
        self._load_current()

    # ---------------------------------------------------------------- lifecycle

    def _is_cold_start(self) -> bool:
        return self.weights_version == 0 or not self.trained

    def _ensure_latent_shape(self) -> None:
        if self.latent.numel() != self.model.hidden_dim:
            self.latent = torch.zeros(self.model.hidden_dim)
            self.latent_updated_at = 0

    def _load_latent(self) -> None:
        if not self.state_file.exists():
            return
        try:
            data = json.loads(self.state_file.read_text(encoding="utf-8"))
            if not isinstance(data, dict):
                return
            values = data.get("latent")
            if not isinstance(values, list) or len(values) != HIDDEN_DIM:
                return
            latent = torch.tensor([float(value) for value in values], dtype=torch.float32)
            if not bool(torch.isfinite(latent).all()):
                return
            self.latent = latent
            self.latent_updated_at = int(data.get("latent_updated_at") or 0)
            self.steps = int(data.get("steps") or 0)
            self.sleeps = int(data.get("sleeps") or 0)
        except (OSError, TypeError, ValueError, json.JSONDecodeError):
            self.latent = torch.zeros(HIDDEN_DIM)

    @staticmethod
    def _checkpoint_model(payload: Any) -> SubconsciousIntuitionNet:
        if not isinstance(payload, dict):
            raise RuntimeError("intuition checkpoint root is not a dictionary")
        arch = payload.get("arch")
        if not isinstance(arch, dict):
            raise RuntimeError("intuition checkpoint arch is missing")
        if int(arch.get("feature_dim", -1)) != TURN_FEATURE_DIM:
            raise RuntimeError("intuition checkpoint feature_dim is unsupported")
        if int(arch.get("hidden_dim", -1)) != HIDDEN_DIM:
            raise RuntimeError("intuition checkpoint hidden_dim is unsupported")
        if int(arch.get("instinct_dim", -1)) != INSTINCT_FEATURE_DIM:
            raise RuntimeError("intuition checkpoint instinct_dim is unsupported")
        state_dict = payload.get("state_dict")
        if not isinstance(state_dict, dict):
            raise RuntimeError("intuition checkpoint has no state_dict")
        model = SubconsciousIntuitionNet().cpu()
        model.load_state_dict(state_dict)
        model.eval()
        return model

    def _load_checkpoint(self, path: Path) -> tuple[dict[str, Any], SubconsciousIntuitionNet, dict[str, Any]]:
        payload = torch.load(path, map_location="cpu", weights_only=True)
        model = self._checkpoint_model(payload)
        version = payload.get("intuition_version", payload.get("weights_version", payload.get("version")))
        if isinstance(version, bool) or not isinstance(version, int) or version < 0:
            raise RuntimeError("intuition checkpoint has an invalid version")
        stats = copy.deepcopy(self.training_stats)
        if isinstance(payload.get("training_stats"), dict):
            stats.update(payload["training_stats"])
        info = {
            "version": int(version),
            "trained": bool(payload.get("trained", version > 0)),
            "training_stats": stats,
        }
        return payload, model, info

    def _load_current(self) -> None:
        if not self.weights_file.exists():
            return
        try:
            _payload, model, info = self._load_checkpoint(self.weights_file)
        except Exception as exc:
            self.model_loaded = False
            self.load_error = str(exc)
            return
        self.model = model
        self.weights_version = info["version"]
        self.trained = info["trained"]
        self.training_stats = info["training_stats"]
        self._ensure_latent_shape()

    def _require_loaded(self) -> None:
        if not self.model_loaded:
            raise ModelUnavailableError(
                f"intuition checkpoint could not be loaded: {self.load_error or 'unknown error'}"
            )

    # --------------------------------------------------------------- persistence

    def _checkpoint_payload(
        self,
        version: int,
        model: SubconsciousIntuitionNet,
        *,
        trained: bool | None = None,
        training_stats: dict[str, Any] | None = None,
        replay: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        return {
            "format_version": 1,
            "version": int(version),
            "weights_version": int(version),
            "intuition_version": int(version),
            "feature_dim": TURN_FEATURE_DIM,
            "hidden_dim": model.hidden_dim,
            "arch": {
                "feature_dim": TURN_FEATURE_DIM,
                "hidden_dim": model.hidden_dim,
                "instinct_dim": model.instinct_dim,
                "affect_dim": len(AFFECT_KEYS),
                "voice_dim": len(VOICE_KEYS),
            },
            "trained": self.trained if trained is None else bool(trained),
            "training_stats": copy.deepcopy(self.training_stats if training_stats is None else training_stats),
            "state_dict": {key: value.detach().cpu().clone() for key, value in model.state_dict().items()},
            "replay": copy.deepcopy(replay or []),
            "created_at": time.time(),
        }

    def _save_checkpoint(self, path: Path, payload: dict[str, Any]) -> None:
        _atomic_write_bytes(path, lambda temporary: torch.save(payload, str(temporary)))

    def _snapshot_path(self, version: int) -> Path:
        return self.snapshots_dir / f"intuition_weights_v{version}.pt"

    def _snapshot_versions(self) -> list[int]:
        if not self.snapshots_dir.exists():
            return []
        versions: list[int] = []
        for entry in self.snapshots_dir.iterdir():
            if entry.is_file():
                match = SNAPSHOT_RE.match(entry.name)
                if match:
                    versions.append(int(match.group(1)))
        return sorted(versions)

    def _write_state_file(self, previous_version: int | None = None) -> None:
        payload = {
            "format_version": 1,
            "weights_version": self.weights_version,
            "latent": [float(value) for value in self.latent.cpu().tolist()],
            "latent_updated_at": int(self.latent_updated_at),
            "steps": int(self.steps),
            "sleeps": int(self.sleeps),
            "total_training_samples": int(self.training_stats.get("total_training_samples", 0)),
            "updated_at": time.time(),
        }
        if previous_version is not None:
            payload["previous_version"] = int(previous_version)
        _atomic_write_text(self.state_file, json.dumps(payload, ensure_ascii=False, indent=2) + "\n")

    def _read_replay(self) -> list[dict[str, Any]]:
        if not self.replay_file.exists():
            return []
        records: list[dict[str, Any]] = []
        try:
            for line in self.replay_file.read_text(encoding="utf-8").splitlines():
                if not line.strip():
                    continue
                try:
                    record = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if isinstance(record, dict) and isinstance(record.get("turn_features"), list):
                    records.append(record)
        except OSError:
            return []
        return records

    def _write_replay(self, records: Iterable[dict[str, Any]]) -> None:
        lines = [
            json.dumps(record, ensure_ascii=False, separators=(",", ":"))
            for record in records
        ]
        _atomic_write_text(self.replay_file, ("\n".join(lines) + "\n") if lines else "")

    @staticmethod
    def _prune_replay(records: Iterable[dict[str, Any]]) -> list[dict[str, Any]]:
        seen: set[str] = set()
        kept: list[dict[str, Any]] = []
        for record in reversed(list(records)):
            identifier = record.get("id")
            if isinstance(identifier, str):
                if identifier in seen:
                    continue
                seen.add(identifier)
            kept.append(record)
        kept.reverse()
        return kept[-INTUITION_REPLAY_LIMIT:]

    # ------------------------------------------------------------------ inference

    def health(self) -> dict[str, Any]:
        with self._lock:
            result = {
                "ok": self.model_loaded,
                "model_loaded": self.model_loaded,
                "weights_version": self.weights_version,
                "intuition_version": self.weights_version,
                "cold_start": self._is_cold_start(),
                "trained": self.trained,
                "latent_updated_at": self.latent_updated_at,
                "feature_dim": TURN_FEATURE_DIM,
                "hidden_dim": HIDDEN_DIM,
            }
            if self.load_error:
                result["error"] = self.load_error
            return result

    def _round_list(self, values: torch.Tensor) -> list[float]:
        return [round(float(value), 6) for value in values.detach().cpu().tolist()]

    def step(self, payload: Any) -> dict[str, Any]:
        request = validate_step_request(payload)
        with self._lock:
            self._require_loaded()
            features = torch.tensor([request["turn_features"]], dtype=torch.float32)
            previous = self.latent.unsqueeze(0)
            with torch.inference_mode():
                hidden = self.model.advance(features, previous)
                affect_logits, voice_logits = self.model.head_logits(hidden)
                affect = self.model.affect_values(affect_logits).squeeze(0)
                voice = self.model.voice_values(voice_logits).squeeze(0)
                instincts = request["instincts"]
                if instincts:
                    instinct_tensor = torch.tensor(
                        [item["features"] for item in instincts], dtype=torch.float32
                    )
                    scores = torch.sigmoid(
                        self.model.instinct_logits(hidden.squeeze(0), instinct_tensor)
                    )
                else:
                    scores = torch.empty(0)
                latent_norm = float(torch.linalg.vector_norm(hidden))
            if not request["dry_run"]:
                self.latent = hidden.squeeze(0).detach().clone()
                self.latent_updated_at = int(time.time())
                self.steps += 1
                self._write_state_file()
            affect_payload = dict(zip(AFFECT_KEYS, self._round_list(affect)))
            voice_payload = dict(zip(VOICE_KEYS, self._round_list(voice)))
            return {
                "ok": True,
                "intuition_version": self.weights_version,
                "weights_version": self.weights_version,
                "cold_start": self._is_cold_start(),
                "affect": affect_payload,
                "voice": voice_payload,
                "instinct_scores": [
                    {"id": item["id"], "score": round(float(score), 6)}
                    for item, score in zip(instincts, scores.cpu().tolist())
                ],
                "latent_norm": round(latent_norm, 6),
                "latent_updated_at": self.latent_updated_at,
            }

    # -------------------------------------------------------------------- sleep

    def sleep(self, payload: Any = None) -> dict[str, Any]:
        request = validate_sleep_request(payload)
        with self._lock:
            self._require_loaded()
            before = float(torch.linalg.vector_norm(self.latent))
            decay = request["decay"]
            used = bool(request["vector"] is not None and not self._is_cold_start())
            with torch.inference_mode():
                next_latent = decay * self.latent
                if used:
                    vector = torch.tensor(request["vector"], dtype=torch.float32)
                    next_latent = next_latent + request["afterglow_weight"] * self.model.sleep_projection(vector)
            self.latent = next_latent.detach().clone()
            self.latent_updated_at = int(time.time())
            self.sleeps += 1
            after = float(torch.linalg.vector_norm(self.latent))
            self._write_state_file()
            return {
                "ok": True,
                "intuition_version": self.weights_version,
                "weights_version": self.weights_version,
                "cold_start": self._is_cold_start(),
                "latent_norm_before": round(before, 6),
                "latent_norm_after": round(after, 6),
                "latent_updated_at": self.latent_updated_at,
                "rem_afterglow_used": used,
                "decay": decay,
                "afterglow_weight": request["afterglow_weight"],
            }

    # ------------------------------------------------------------------ training

    @staticmethod
    def _group_samples(samples: list[dict[str, Any]]) -> list[list[dict[str, Any]]]:
        groups: dict[str, list[dict[str, Any]]] = {}
        for index, sample in enumerate(samples):
            key = sample.get("session_id") or f"__isolated_{sample.get('id', index)}"
            groups.setdefault(str(key), []).append(sample)
        result: list[list[dict[str, Any]]] = []
        for key in sorted(groups):
            group = sorted(
                groups[key],
                key=lambda item: (
                    int(item.get("observed_turn") or 0),
                    float(item.get("created_at") or 0),
                    str(item.get("id") or ""),
                ),
            )
            result.append(group)
        return result

    @staticmethod
    def _sample_loss(
        model: SubconsciousIntuitionNet,
        sample: dict[str, Any],
        hidden: torch.Tensor,
    ) -> torch.Tensor | None:
        targets = sample.get("targets") or {}
        weights = sample.get("head_weights") or {"affect": 1, "voice": 1, "instinct": 1}
        affect_targets = targets.get("affect") or {}
        voice_targets = targets.get("voice") or {}
        target_weights = sample.get("target_weights") or {}
        total = torch.zeros((), dtype=hidden.dtype)
        total_weight = 0.0
        if affect_targets or voice_targets:
            affect_logits, voice_logits = model.head_logits(hidden)
        if affect_targets:
            values = model.affect_values(affect_logits)[0]
            losses = []
            loss_weights = []
            for index, key in enumerate(AFFECT_KEYS):
                if key not in affect_targets:
                    continue
                target = torch.tensor(affect_targets[key], dtype=hidden.dtype)
                if key == "valence":
                    item_loss = F.mse_loss(values[index], target)
                else:
                    item_loss = F.binary_cross_entropy_with_logits(affect_logits[0, index], target)
                weight = float((target_weights.get("affect") or {}).get(key, 1.0))
                if weight > 0:
                    losses.append(item_loss * weight)
                    loss_weights.append(weight)
            if losses:
                total = total + torch.stack(losses).sum() / float(sum(loss_weights)) * float(weights.get("affect", 1))
                total_weight += float(weights.get("affect", 1))
        if voice_targets:
            losses = []
            loss_weights = []
            for index, key in enumerate(VOICE_KEYS):
                if key not in voice_targets:
                    continue
                target = torch.tensor(voice_targets[key], dtype=hidden.dtype)
                item_loss = F.binary_cross_entropy_with_logits(voice_logits[0, index], target)
                weight = float((target_weights.get("voice") or {}).get(key, 1.0))
                if weight > 0:
                    losses.append(item_loss * weight)
                    loss_weights.append(weight)
            if losses:
                total = total + torch.stack(losses).sum() / float(sum(loss_weights)) * float(weights.get("voice", 1))
                total_weight += float(weights.get("voice", 1))
        feedback = sample.get("instinct_feedback") or []
        if feedback:
            features = torch.tensor([item["features"] for item in feedback], dtype=hidden.dtype)
            logits = model.instinct_logits(hidden.squeeze(0), features)
            labels = torch.tensor([item["label"] for item in feedback], dtype=hidden.dtype)
            feedback_weights = torch.tensor(
                [item.get("weight", 1.0) for item in feedback], dtype=hidden.dtype
            )
            weighted = F.binary_cross_entropy_with_logits(logits, labels, reduction="none")
            denom = float(feedback_weights.sum()) or 1.0
            instinct_loss = (weighted * feedback_weights).sum() / denom
            total = total + instinct_loss * float(weights.get("instinct", 1))
            total_weight += float(weights.get("instinct", 1))
        if total_weight <= 0:
            return None
        return total / total_weight

    def _dataset_loss(
        self,
        model: SubconsciousIntuitionNet,
        samples: list[dict[str, Any]],
    ) -> torch.Tensor | None:
        losses: list[torch.Tensor] = []
        for group in self._group_samples(samples):
            hidden = torch.zeros(1, model.hidden_dim)
            for index, sample in enumerate(group):
                if index > 0 and index % INTUITION_SEQUENCE_LIMIT == 0:
                    hidden = torch.zeros(1, model.hidden_dim)
                features = torch.tensor([sample["turn_features"]], dtype=torch.float32)
                hidden = model.advance(features, hidden)
                loss = self._sample_loss(model, sample, hidden)
                if loss is not None:
                    losses.append(loss)
        if not losses:
            return None
        return torch.stack(losses).mean()

    def _evaluate(self, samples: list[dict[str, Any]]) -> float | None:
        if not samples:
            return None
        was_training = self.model.training
        self.model.eval()
        try:
            with torch.inference_mode():
                loss = self._dataset_loss(self.model, samples)
            return None if loss is None else float(loss.item())
        finally:
            self.model.train(was_training)

    def train(self, payload: Any) -> dict[str, Any]:
        samples = validate_train_request(payload)
        with self._lock:
            self._require_loaded()
            before_version = self.weights_version
            history = self._read_replay()
            replay_loss_before = self._evaluate(history)
            candidate = copy.deepcopy(self.model).cpu()
            candidate.train()
            optimizer = torch.optim.AdamW(candidate.parameters(), lr=INTUITION_TRAIN_LR)
            combined = history + samples
            last_training_loss: float | None = None
            for _epoch in range(INTUITION_TRAIN_EPOCHS):
                optimizer.zero_grad()
                loss = self._dataset_loss(candidate, combined)
                if loss is None:
                    raise CortexInputError("intuition training has no valid supervision signal")
                loss.backward()
                torch.nn.utils.clip_grad_norm_(candidate.parameters(), 1.0)
                optimizer.step()
                last_training_loss = float(loss.item())
            candidate.eval()
            after_model = candidate
            self.model.eval()
            with torch.inference_mode():
                replay_loss_after_tensor = self._dataset_loss(after_model, history) if history else None
            replay_loss_after = (
                None if replay_loss_after_tensor is None else float(replay_loss_after_tensor.item())
            )
            after_version = before_version + 1
            history_before = self._prune_replay(history)
            history_after = self._prune_replay(history + samples)
            stats = copy.deepcopy(self.training_stats)
            stats["total_training_samples"] = int(stats.get("total_training_samples") or 0) + len(samples)
            stats["train_calls"] = int(stats.get("train_calls") or 0) + 1
            stats["last_train_loss"] = last_training_loss
            stats["last_replay_loss"] = replay_loss_after
            stats["last_replay_loss_before"] = replay_loss_before
            old_payload = self._checkpoint_payload(
                before_version,
                self.model,
                trained=self.trained,
                training_stats=self.training_stats,
                replay=history_before,
            )
            new_payload = self._checkpoint_payload(
                after_version,
                after_model,
                trained=True,
                training_stats=stats,
                replay=history_after,
            )
            self._save_checkpoint(self._snapshot_path(before_version), old_payload)
            self._save_checkpoint(self.weights_file, new_payload)
            self.model = after_model
            self.model.eval()
            self.weights_version = after_version
            self.trained = True
            self.training_stats = stats
            self._write_replay(history_after)
            self._write_state_file(previous_version=before_version)
            return {
                "ok": True,
                "pre_version": before_version,
                "post_version": after_version,
                "intuition_version": after_version,
                "weights_version": after_version,
                "trained_samples": len(samples),
                "replay_samples": len(history),
                "loss": last_training_loss,
                "replay_loss_before": replay_loss_before,
                "replay_loss_after": replay_loss_after,
                "cold_start": False,
                "snapshot_saved": True,
            }

    # ------------------------------------------------------------------ rollback

    def rollback(self) -> dict[str, Any]:
        with self._lock:
            self._require_loaded()
            versions = [v for v in self._snapshot_versions() if v < self.weights_version]
            if not versions:
                raise RollbackUnavailableError("no previous intuition snapshot is available")
            target_version = versions[-1]
            snapshot_path = self._snapshot_path(target_version)
            payload, restored, info = self._load_checkpoint(snapshot_path)
            version = payload.get("intuition_version", payload.get("weights_version"))
            if int(version) != target_version:
                raise RuntimeError("intuition snapshot version does not match its filename")
            previous_version = self.weights_version
            replay_records = payload.get("replay")
            if not isinstance(replay_records, list):
                replay_records = None
            roundtrip = self._checkpoint_payload(
                target_version,
                restored,
                trained=info["trained"],
                training_stats=info["training_stats"],
                replay=replay_records,
            )
            self._save_checkpoint(self.weights_file, roundtrip)
            self.model = restored
            self.weights_version = target_version
            self.trained = info["trained"]
            self.training_stats = info["training_stats"]
            if replay_records is not None:
                self._write_replay(replay_records)
            try:
                snapshot_path.unlink()
            except OSError:
                pass
            self._ensure_latent_shape()
            self._write_state_file(previous_version=previous_version)
            return {
                "ok": True,
                "weights_version": target_version,
                "intuition_version": target_version,
                "rolled_back_from": previous_version,
                "cold_start": self._is_cold_start(),
                "latent_retained": True,
            }

    def snapshot_state(self) -> dict[str, Any]:
        with self._lock:
            return {
                "weights_version": self.weights_version,
                "latent_norm": round(float(torch.linalg.vector_norm(self.latent)), 6),
                "latent_updated_at": self.latent_updated_at,
                "steps": self.steps,
                "sleeps": self.sleeps,
            }
