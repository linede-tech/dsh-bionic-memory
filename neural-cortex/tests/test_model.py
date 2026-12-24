"""Unit tests for ExpandableMicroMoE, topology persistence and rollback."""

from __future__ import annotations

import json
import math
import sys
import tempfile
import unittest
from pathlib import Path

import torch


NEURAL_DIR = Path(__file__).resolve().parents[1]
if str(NEURAL_DIR) not in sys.path:
    sys.path.insert(0, str(NEURAL_DIR))

from model import (  # noqa: E402
    BRANCH_HIDDEN,
    FEATURE_DIM,
    MAX_BRANCHES,
    QUERY_VECTOR_DIM,
    BranchLimitError,
    BranchNotFoundError,
    BranchStillActiveError,
    CortexInputError,
    ExpandableMicroMoE,
    NeuralCortex,
    RollbackUnavailableError,
    validate_rerank_request,
    validate_train_request,
)


def sample_features(seed: int = 0) -> list[float]:
    values = [0.0] * FEATURE_DIM
    values[seed % FEATURE_DIM] = 1.0
    values[384] = 0.25
    values[389] = 1.0
    return values


def rerank_payload(count: int = 5) -> dict:
    vector = [0.0] * QUERY_VECTOR_DIM
    vector[0] = 1.0
    return {
        "query": {"vector": vector, "valence": 0.1, "arousal": 0.2},
        "candidates": [
            {"id": f"ep_{index}", "features": sample_features(index)}
            for index in range(count)
        ],
    }


def training_samples() -> list[dict]:
    return [
        {"features": sample_features(0), "label": 1, "weight": 1.0},
        {"features": sample_features(1), "label": 0, "weight": 0.5},
        {"features": sample_features(2), "label": 1, "weight": 1.0},
        {"features": sample_features(3), "label": 0, "weight": 0.5},
    ]


def checkpoint_arch(path: Path) -> dict:
    payload = torch.load(path, map_location="cpu", weights_only=True)
    return payload["arch"]


def score_map(result: dict) -> dict[str, float]:
    return {item["id"]: item["neural_score"] for item in result["scores"]}


def rem_features(index: int) -> list[float]:
    return [((offset * 31 + index * 17) % 29 - 14) / 14 for offset in range(FEATURE_DIM)]


def rem_payload() -> dict:
    return {
        "seeds": [{"id": f"seed_{i}", "features": rem_features(i)} for i in range(3)],
        "candidates": [
            {"id": f"old_{i}", "features": rem_features(100 + i)} for i in range(12)
        ],
        "max_pairs": 3,
        "noise_scale": 0.15,
        "alpha": 0.6,
        "seed": 424242,
    }


class NeuralCortexTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory(prefix="dsh-neural-cortex-test-")
        self.directory = Path(self.temporary.name) / "cortex"
        self.service = NeuralCortex(self.directory)

    def tearDown(self) -> None:
        self.temporary.cleanup()

    def test_trunk_parameters_and_input_validation(self) -> None:
        model = ExpandableMicroMoE()
        parameters = sum(parameter.numel() for parameter in model.parameters())
        self.assertEqual(parameters, 54_465)
        self.assertEqual(model.branch_count, 0)
        self.assertEqual(model.max_branches, MAX_BRANCHES)
        self.assertIsNone(model.gate)
        inputs = torch.tensor([sample_features(0), sample_features(1)], dtype=torch.float32)
        with torch.inference_mode():
            logits = model(inputs)
            direct = torch.sigmoid(model.trunk(inputs).reshape(-1))
            self.assertTrue(torch.allclose(torch.sigmoid(logits), direct))
            self.assertEqual(logits.shape[0], 2)

        self.assertEqual(validate_rerank_request(rerank_payload())[0][1][384], 0.25)
        bad = rerank_payload()
        bad["candidates"][0]["features"] = [0.0] * (FEATURE_DIM - 1)
        with self.assertRaises(CortexInputError):
            validate_rerank_request(bad)
        bad = rerank_payload()
        bad["candidates"].append(dict(bad["candidates"][0]))
        with self.assertRaises(CortexInputError):
            validate_rerank_request(bad)
        with self.assertRaises(CortexInputError):
            validate_train_request(
                {"samples": [{"features": sample_features(), "label": 2}]}
            )
        with self.assertRaises(CortexInputError):
            validate_train_request(
                {
                    "samples": [
                        {"features": sample_features(), "label": 1, "weight": float("nan")}
                    ]
                }
            )
        with self.assertRaises(CortexInputError):
            validate_train_request(
                {"samples": training_samples()[:1], "allow_auto_expand": "yes"}
            )

    def test_cold_start_rerank_is_labelled_and_writes_nothing(self) -> None:
        health = self.service.health()
        self.assertTrue(health["ok"])
        self.assertTrue(health["model_loaded"])
        self.assertEqual(health["weights_version"], 0)
        self.assertTrue(health["cold_start"])
        self.assertEqual(health["branch_count"], 0)
        self.assertEqual(health["max_branches"], 4)

        result = self.service.rerank(rerank_payload())
        self.assertTrue(result["ok"])
        self.assertEqual(result["weights_version"], 0)
        self.assertTrue(result["cold_start"])
        self.assertEqual(result["branch_count"], 0)
        self.assertEqual(len(result["scores"]), 5)
        self.assertEqual(
            {item["id"] for item in result["scores"]}, {f"ep_{i}" for i in range(5)}
        )
        scores = [item["neural_score"] for item in result["scores"]]
        self.assertTrue(all(math.isfinite(score) and 0 <= score <= 1 for score in scores))
        self.assertEqual(scores, sorted(scores, reverse=True))
        self.assertFalse(self.directory.exists())

    def test_zero_init_expansion_is_numerically_invisible_and_preserves_cold_start(self) -> None:
        payload = rerank_payload(8)
        before_result = self.service.rerank(payload)
        before = score_map(before_result)

        expanded = self.service.expand_branch("b1")
        self.assertTrue(expanded["ok"])
        self.assertEqual(expanded["weights_version"], 1)
        self.assertEqual(expanded["branch_id"], "b1")
        self.assertEqual(expanded["branch_count"], 1)
        self.assertTrue(expanded["cold_start"], "an expansion alone must not enable random weights")

        after_result = self.service.rerank(payload)
        after = score_map(after_result)
        max_difference = max(abs(before[key] - after[key]) for key in before)
        self.assertLess(max_difference, 1e-3)
        self.assertTrue(after_result["cold_start"])
        self.assertEqual(after_result["weights_version"], 1)

        arch = checkpoint_arch(self.service.weights_file)
        self.assertEqual(arch["input_dim"], 392)
        self.assertEqual(arch["trunk_hidden"], [128, 32])
        self.assertEqual(arch["branch_hidden"], 16)
        self.assertEqual(arch["max_branches"], 4)
        self.assertEqual(len(arch["branches"]), 1)
        branch = arch["branches"][0]
        self.assertEqual(branch["id"], "b1")
        self.assertIn("created_at", branch)
        self.assertIn("last_active_at", branch)
        self.assertEqual(branch["avg_gate_weight"], 0.0)
        self.assertEqual(checkpoint_arch(self.service._snapshot_path(0))["branches"], [])
        self.assertEqual(checkpoint_arch(self.service._snapshot_path(0))["max_branches"], 4)

        train = self.service.train({"samples": training_samples()})
        self.assertEqual(train["weights_version"], 2)
        self.assertFalse(train["cold_start"])
        self.assertEqual(train["branch_count"], 1)
        rolled = self.service.rollback()
        self.assertEqual(rolled["weights_version"], 1)
        self.assertEqual(rolled["branch_count"], 1)
        self.assertTrue(rolled["cold_start"], "rollback to the untrained expanded snapshot stays cold")
        self.assertTrue(self.service.rerank(payload)["cold_start"])

    def test_cross_structure_rollback_0_to_1_branch_and_back(self) -> None:
        first = self.service.train({"samples": training_samples()})
        self.assertEqual(first["weights_version"], 1)
        self.assertEqual(first["branch_count"], 0)
        self.assertFalse(first["cold_start"])

        expanded = self.service.expand_branch("specialist", freeze_trunk=True)
        self.assertEqual(expanded["weights_version"], 2)
        self.assertEqual(expanded["branch_count"], 1)
        self.assertFalse(expanded["cold_start"])
        self.assertAlmostEqual(expanded["trunk_lr_scale"], 0.1)
        self.assertAlmostEqual(
            checkpoint_arch(self.service.weights_file)["trunk_lr_scale"], 0.1
        )

        second = self.service.train(
            {
                "samples": [
                    {"features": sample_features(4), "label": 1, "weight": 1.0},
                    {"features": sample_features(5), "label": 0, "weight": 0.5},
                ]
            }
        )
        self.assertEqual(second["weights_version"], 3)
        self.assertEqual(second["branch_count"], 1)
        self.assertEqual(
            [branch["id"] for branch in checkpoint_arch(self.service.weights_file)["branches"]],
            ["specialist"],
        )

        rolled = self.service.rollback()
        self.assertEqual(rolled["weights_version"], 2)
        self.assertEqual(rolled["branch_count"], 1)
        self.assertFalse(rolled["cold_start"])
        self.assertEqual(len(self.service.rerank(rerank_payload())["scores"]), 5)

        rolled = self.service.rollback()
        self.assertEqual(rolled["weights_version"], 1)
        self.assertEqual(rolled["branch_count"], 0)
        self.assertFalse(rolled["cold_start"])
        self.assertAlmostEqual(checkpoint_arch(self.service.weights_file)["trunk_lr_scale"], 1.0)
        self.assertEqual(checkpoint_arch(self.service.weights_file)["branches"], [])
        self.assertEqual(len(self.service.rerank(rerank_payload())["scores"]), 5)
        self.assertEqual(self.service.health()["branch_count"], 0)

        rolled = self.service.rollback()
        self.assertEqual(rolled["weights_version"], 0)
        self.assertEqual(rolled["branch_count"], 0)
        self.assertTrue(rolled["cold_start"])
        with self.assertRaises(RollbackUnavailableError):
            self.service.rollback()

    def test_branch_limit_prune_and_cross_structure_rollback(self) -> None:
        self.service.train({"samples": training_samples()})
        for _ in range(MAX_BRANCHES):
            self.service.expand_branch()
        self.assertEqual(self.service.model.branch_count, 4)
        version_at_limit = self.service.weights_version
        with self.assertRaises(BranchLimitError):
            self.service.expand_branch("overflow")
        self.assertEqual(self.service.weights_version, version_at_limit)
        self.assertEqual(self.service.model.branch_count, 4)

        with self.assertRaises(BranchStillActiveError):
            self.service.prune_branch("b1", min_inactive_seconds=999999)
        with self.assertRaises(BranchNotFoundError):
            self.service.prune_branch("missing")

        pruned = self.service.prune_branch("b2")
        self.assertTrue(pruned["ok"])
        self.assertEqual(pruned["branch_count"], 3)
        self.assertEqual(pruned["weights_version"], version_at_limit + 1)
        current_ids = [branch["id"] for branch in checkpoint_arch(self.service.weights_file)["branches"]]
        self.assertEqual(current_ids, ["b1", "b3", "b4"])
        scores = self.service.rerank(rerank_payload())["scores"]
        self.assertEqual(len(scores), 5)
        self.assertTrue(all(math.isfinite(item["neural_score"]) for item in scores))

        rolled = self.service.rollback()
        self.assertEqual(rolled["branch_count"], 4)
        self.assertEqual(rolled["weights_version"], version_at_limit)
        restored_ids = [branch["id"] for branch in checkpoint_arch(self.service.weights_file)["branches"]]
        self.assertEqual(restored_ids, ["b1", "b2", "b3", "b4"])
        self.assertEqual(len(self.service.rerank(rerank_payload())["scores"]), 5)

    def test_train_saves_weights_snapshot_and_replay_only_in_cortex_dir(self) -> None:
        payload = self.service.rerank(rerank_payload())
        self.assertTrue(payload["cold_start"])
        trained = self.service.train(
            {"samples": [training_samples()[0], training_samples()[1]]}
        )
        self.assertTrue(trained["ok"])
        self.assertEqual(trained["weights_version"], 1)
        self.assertEqual(trained["previous_version"], 0)
        self.assertFalse(trained["cold_start"])
        self.assertEqual(trained["samples_used"], 2)
        self.assertEqual(trained["replay_samples"], 0)
        self.assertTrue(self.service.weights_file.exists())
        self.assertTrue((self.directory / "neural_snapshots" / "neural_weights_v0.pt").exists())
        self.assertTrue((self.directory / "neural_replay.jsonl").exists())
        self.assertTrue((self.directory / "neural_state.json").exists())
        self.assertLess(self.service.weights_file.stat().st_size, 2 * 1024 * 1024)
        arch = checkpoint_arch(self.service.weights_file)
        self.assertEqual(arch["branches"], [])
        self.assertEqual(arch["max_branches"], 4)

        after = self.service.health()
        self.assertEqual(after["weights_version"], 1)
        self.assertFalse(after["cold_start"])
        scores = self.service.rerank(rerank_payload())["scores"]
        self.assertEqual(len(scores), 5)

    def test_replay_is_used_and_rollback_restores_previous_snapshot(self) -> None:
        self.service.train(
            {"samples": [training_samples()[0], training_samples()[1]]}
        )
        replay_after_first = self.service.replay_file.read_text(encoding="utf-8")
        second = self.service.train(
            {"samples": [{"features": sample_features(2), "label": 1, "weight": 1.0}]}
        )
        self.assertEqual(second["weights_version"], 2)
        self.assertGreater(second["replay_samples"], 0)
        self.assertEqual(second["samples_used"], 1 + second["replay_samples"])
        self.assertIsNotNone(second["replay_loss"])
        self.assertGreater(second["total_training_samples"], 1)
        self.assertTrue((self.directory / "neural_snapshots" / "neural_weights_v1.pt").exists())
        self.assertNotEqual(self.service.replay_file.read_text(encoding="utf-8"), replay_after_first)

        rolled = self.service.rollback()
        self.assertEqual(rolled["weights_version"], 1)
        self.assertEqual(rolled["rolled_back_from"], 2)
        self.assertFalse(rolled["cold_start"])
        self.assertEqual(
            self.service.replay_file.read_text(encoding="utf-8"),
            replay_after_first,
            "rollback must restore the replay buffer to its pre-training snapshot",
        )
        self.assertTrue((self.directory / "neural_snapshots" / "neural_weights_v0.pt").exists())
        self.assertFalse((self.directory / "neural_snapshots" / "neural_weights_v1.pt").exists())

        rolled = self.service.rollback()
        self.assertEqual(rolled["weights_version"], 0)
        self.assertTrue(rolled["cold_start"])
        self.assertEqual(self.service.health()["weights_version"], 0)
        with self.assertRaises(RollbackUnavailableError):
            self.service.rollback()

    def test_expansion_telemetry_and_opt_in_auto_expand(self) -> None:
        service = NeuralCortex(
            self.directory,
            expansion_sample_threshold=2,
            replay_loss_threshold=0.0,
            loss_rebound_ratio=0.25,
        )
        first = service.train({"samples": training_samples()[:2]})
        self.assertFalse(first["expansion_suggested"], "no replay set exists yet")
        self.assertEqual(first["total_training_samples"], 2)
        self.assertFalse(first["auto_expanded"])
        self.assertEqual(first["branch_count"], 0)

        second = service.train({"samples": training_samples()[2:3]})
        self.assertTrue(second["expansion_suggested"])
        self.assertFalse(second["auto_expanded"], "auto expansion is opt-in")
        self.assertEqual(second["branch_count"], 0)
        self.assertEqual(second["total_training_samples"], 3)
        self.assertIsNotNone(second["replay_loss"])
        self.assertGreater(second["replay_loss"], 0)

        third = service.train(
            {"samples": training_samples()[3:4], "allow_auto_expand": True}
        )
        self.assertTrue(third["expansion_suggested"])
        self.assertTrue(third["auto_expanded"])
        self.assertEqual(third["auto_expanded_branch_id"], "b1")
        self.assertEqual(third["trained_weights_version"], 3)
        self.assertEqual(third["weights_version"], 4)
        self.assertEqual(third["branch_count"], 1)
        self.assertEqual(service.health()["branch_count"], 1)
        self.assertEqual(len(checkpoint_arch(service.weights_file)["branches"]), 1)

        # Fill the branch budget; suggestions continue, but auto-expansion stops safely.
        for _ in range(3):
            service.expand_branch()
        self.assertEqual(service.model.branch_count, 4)
        at_limit = service.train(
            {"samples": training_samples()[:1], "allow_auto_expand": True}
        )
        self.assertTrue(at_limit["expansion_suggested"])
        self.assertFalse(at_limit["auto_expanded"])
        self.assertEqual(at_limit["branch_count"], 4)

    def test_reload_reads_arch_and_weights_from_same_runtime_dir(self) -> None:
        self.service.train({"samples": training_samples()})
        self.service.expand_branch("reloadable")
        first = self.service.rerank(rerank_payload())["scores"]
        reloaded = NeuralCortex(self.directory)
        health = reloaded.health()
        self.assertEqual(health["weights_version"], 2)
        self.assertEqual(health["branch_count"], 1)
        self.assertFalse(health["cold_start"])
        second = reloaded.rerank(rerank_payload())["scores"]
        self.assertEqual(first, second)
        self.assertEqual(reloaded.branch_meta[0]["id"], "reloadable")
        self.assertEqual(BRANCH_HIDDEN, 16)

    def test_rem_dream_cold_start_and_candidate_shortage_are_safe(self) -> None:
        payload = rem_payload()
        cold = self.service.rem_dream(payload)
        self.assertTrue(cold["ok"])
        self.assertTrue(cold["cold_start"])
        self.assertEqual(cold["pairs"], [])
        self.assertEqual(cold["seed_used"], 424242)
        self.assertEqual(cold["active_branches"], [])

        self.service.train({"samples": training_samples()})
        empty_seeds = self.service.rem_dream(
            {**payload, "seeds": []}
        )
        self.assertFalse(empty_seeds["cold_start"])
        self.assertEqual(empty_seeds["pairs"], [])

        one_candidate = self.service.rem_dream(
            {**payload, "candidates": payload["candidates"][:1]}
        )
        self.assertEqual(one_candidate["pairs"], [])
        self.assertFalse(one_candidate["cold_start"])
        self.assertEqual(one_candidate["seed_used"], 424242)

    def test_rem_dream_is_reproducible_excludes_self_and_uses_192d_raw_cosine(self) -> None:
        self.service.rerank(rerank_payload())
        self.service.train({"samples": training_samples()})
        payload = rem_payload()
        first = self.service.rem_dream(payload)
        second = self.service.rem_dream(payload)
        self.assertEqual(first, second)
        self.assertFalse(first["cold_start"])
        self.assertTrue(0 < len(first["pairs"]) <= payload["max_pairs"])
        self.assertEqual(first["seed_used"], 424242)
        self.assertEqual(first["branch_count"], 0)
        self.assertEqual(first["active_branches"], [])

        seen_ids: set[str] = set()
        seed_by_id = {item["id"]: item for item in payload["seeds"]}
        candidate_by_id = {item["id"]: item for item in payload["candidates"]}
        for pair in first["pairs"]:
            identifiers = [pair["seed_id"], pair["anchor_id"], pair["collided_id"]]
            self.assertEqual(len(set(identifiers)), 3)
            self.assertTrue(seen_ids.isdisjoint(identifiers))
            seen_ids.update(identifiers)
            self.assertIsNone(pair["dominant_branch"])
            self.assertIsNone(pair["gate_weights"])
            seed = seed_by_id[pair["seed_id"]]["features"]
            collided = candidate_by_id[pair["collided_id"]]["features"]
            a = seed[192:384]
            b = collided[192:384]
            norm = math.sqrt(sum(v * v for v in a)) * math.sqrt(sum(v * v for v in b))
            expected_raw = sum(x * y for x, y in zip(a, b)) / norm
            self.assertAlmostEqual(
                pair["raw_cosine_similarity"], round(expected_raw, 6), places=6
            )
            self.assertTrue(-1.0 <= pair["raw_cosine_similarity"] <= 1.0)
            self.assertTrue(-1.0 <= pair["latent_similarity"] <= 1.0)

        # With a branch present, gates must be a normalized route distribution.
        self.service.expand_branch("b1")
        with torch.no_grad():
            self.service.model.gate.bias[-1] = 8.0
            self.service.model.gate.weight[-1].zero_()
        branched = self.service.rem_dream(payload)
        self.assertFalse(branched["cold_start"])
        self.assertGreater(branched["branch_count"], 0)
        self.assertTrue(branched["pairs"])
        for pair in branched["pairs"]:
            gate_weights = pair["gate_weights"]
            self.assertIsInstance(gate_weights, dict)
            self.assertEqual(set(gate_weights), {"trunk", "b1"})
            self.assertAlmostEqual(sum(gate_weights.values()), 1.0, places=5)
            self.assertEqual(pair["dominant_branch"], "b1")
        self.assertEqual(branched["active_branches"], ["b1"])

        changed_seed = {**payload, "seed": 424243}
        different = self.service.rem_dream(changed_seed)
        self.assertEqual(different["seed_used"], 424243)

    def test_branch_activity_ema_threshold_and_state_persistence(self) -> None:
        self.service.train({"samples": training_samples()})
        self.service.expand_branch("b1")
        # New branches are initialized inactive at created_at, not falsely pruned.
        self.assertEqual(
            self.service.branch_meta[0]["last_active_at"],
            self.service.branch_meta[0]["created_at"],
        )
        self.service.branch_meta[0]["last_active_at"] = 1
        self.service._write_state_file()
        before = self.service.health()
        self.assertFalse(before["branches"][0]["avg_gate_weight"] >= 0.02)
        self.service.rerank(rerank_payload())
        after_tiny = self.service.health()["branches"][0]
        self.assertGreater(after_tiny["avg_gate_weight"], 0.0)
        self.assertEqual(after_tiny["last_active_at"], 1, "tiny gate must not refresh last_active_at")
        persisted = json.loads(self.service.state_file.read_text(encoding="utf-8"))
        self.assertAlmostEqual(
            persisted["branches"][0]["avg_gate_weight"],
            after_tiny["avg_gate_weight"],
            places=8,
        )
        reloaded = NeuralCortex(self.directory)
        self.assertEqual(
            reloaded.branch_meta[0]["avg_gate_weight"],
            after_tiny["avg_gate_weight"],
        )
        self.assertEqual(reloaded.branch_meta[0]["last_active_at"], 1)

        # Force an active branch: mean gate >= threshold must refresh and persist.
        with torch.no_grad():
            self.service.model.gate.bias[-1] = 8.0
            self.service.model.gate.weight[-1].zero_()
        self.service.rerank(rerank_payload())
        active = self.service.health()["branches"][0]
        self.assertGreaterEqual(active["avg_gate_weight"], 0.02)
        self.assertGreater(active["last_active_at"], 1)
        self.assertGreater(
            json.loads(self.service.state_file.read_text(encoding="utf-8"))["branches"][0][
                "last_active_at"
            ],
            1,
        )

        # Training also updates and persists gate EMA / activity.
        trained = self.service.train({"samples": training_samples()[:2]})
        self.assertTrue(trained["ok"])
        arch = checkpoint_arch(self.service.weights_file)
        self.assertGreaterEqual(arch["branches"][0]["avg_gate_weight"], 0.02)
        self.assertGreater(arch["branches"][0]["last_active_at"], 1)

    def test_http_expand_prune_and_auto_expand_contract(self) -> None:
        import warnings

        warnings.filterwarnings("ignore", message=".*starlette.testclient.*")
        from fastapi.testclient import TestClient

        from server import create_app

        app = create_app(
            self.directory,
            expansion_sample_threshold=2,
            replay_loss_threshold=0.0,
            loss_rebound_ratio=0.25,
        )
        with TestClient(app) as client:
            first = client.post("/train", json={"samples": training_samples()[:2]})
            self.assertEqual(first.status_code, 200, first.text)
            self.assertFalse(first.json()["expansion_suggested"])

            auto = client.post(
                "/train",
                json={
                    "samples": training_samples()[2:3],
                    "allow_auto_expand": True,
                },
            )
            self.assertEqual(auto.status_code, 200, auto.text)
            auto_body = auto.json()
            self.assertTrue(auto_body["expansion_suggested"])
            self.assertTrue(auto_body["auto_expanded"])
            self.assertEqual(auto_body["auto_expanded_branch_id"], "b1")
            self.assertEqual(auto_body["branch_count"], 1)
            self.assertEqual(auto_body["weights_version"], 3)
            self.assertEqual(auto_body["trained_weights_version"], 2)
            self.assertEqual(client.get("/health").json()["branch_count"], 1)

            expanded = client.post("/expand")
            self.assertEqual(expanded.status_code, 200, expanded.text)
            self.assertEqual(expanded.json()["branch_id"], "b2")
            self.assertEqual(expanded.json()["branch_count"], 2)

            missing = client.post("/prune", json={"branch_id": "no-such"})
            self.assertEqual(missing.status_code, 404)
            guard = client.post(
                "/prune", json={"branch_id": "b1", "min_inactive_seconds": 999999}
            )
            self.assertEqual(guard.status_code, 409)
            pruned = client.post("/prune", json={"branch_id": "b1"})
            self.assertEqual(pruned.status_code, 200, pruned.text)
            self.assertEqual(pruned.json()["branch_count"], 1)
            restored = client.post("/rollback")
            self.assertEqual(restored.status_code, 200, restored.text)
            self.assertEqual(restored.json()["branch_count"], 2)

            # Fill the hard budget and verify the HTTP safety valve is explicit.
            self.assertTrue(client.post("/expand").json()["ok"])
            self.assertTrue(client.post("/expand").json()["ok"])
            at_limit = client.post("/expand", json={"name": "overflow"})
            self.assertEqual(at_limit.status_code, 409)
            self.assertIn("branch limit", at_limit.json()["detail"])
            self.assertTrue(client.post("/rerank", json=rerank_payload(2)).json()["ok"])
            rem = client.post("/rem-dream", json=rem_payload())
            self.assertEqual(rem.status_code, 200, rem.text)
            rem_body = rem.json()
            self.assertIn("cold_start", rem_body)
            self.assertEqual(rem_body["seed_used"], 424242)
            self.assertIn("pairs", rem_body)


if __name__ == "__main__":
    unittest.main(verbosity=2)
