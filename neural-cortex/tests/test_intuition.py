from __future__ import annotations

import json
import math
import sys
import tempfile
import unittest
from pathlib import Path

import torch


ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from intuition import (  # noqa: E402
    AFFECT_KEYS,
    HIDDEN_DIM,
    TURN_FEATURE_DIM,
    VOICE_KEYS,
    IntuitionCortex,
)


def feature_vec(seed: int, dim: int = TURN_FEATURE_DIM) -> list[float]:
    return [((seed * 31 + index * 17) % 37 - 18) / 18 for index in range(dim)]


def sample(identifier: str, turn: int = 1, *, affect: dict | None = None, voice: dict | None = None) -> dict:
    return {
        "id": identifier,
        "created_at": 1000 + turn,
        "session_id": "session-test",
        "observed_turn": turn,
        "reaction_turn": turn + 1,
        "turn_features": feature_vec(turn),
        "targets": {
            "affect": affect if affect is not None else {"valence": 0.2},
            "voice": voice if voice is not None else {},
        },
        "instinct_feedback": [],
    }


class IntuitionModelTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.directory = Path(self.temp.name) / "cortex"
        self.intuition = IntuitionCortex(self.directory)

    def tearDown(self) -> None:
        self.temp.cleanup()

    def test_cold_start_latent_step_persistence_and_dry_run(self) -> None:
        self.assertEqual(self.intuition.health()["weights_version"], 0)
        self.assertTrue(self.intuition.health()["cold_start"])
        first = self.intuition.step(
            {
                "turn_features": feature_vec(1),
                "instincts": [{"id": "skill_a", "features": feature_vec(2, 192)}],
            }
        )
        self.assertTrue(first["cold_start"])
        self.assertEqual(first["intuition_version"], 0)
        self.assertEqual(len(first["instinct_scores"]), 1)
        self.assertEqual(first["instinct_scores"][0]["id"], "skill_a")
        self.assertGreater(first["latent_norm"], 0)
        self.assertTrue(self.intuition.state_file.exists())
        saved = json.loads(self.intuition.state_file.read_text(encoding="utf-8"))
        self.assertEqual(len(saved["latent"]), HIDDEN_DIM)

        before = self.intuition.latent.clone()
        state_text = self.intuition.state_file.read_text(encoding="utf-8")
        dry = self.intuition.step(
            {"turn_features": feature_vec(9), "dry_run": True}
        )
        self.assertTrue(dry["ok"])
        self.assertTrue(torch.equal(before, self.intuition.latent))
        self.assertEqual(state_text, self.intuition.state_file.read_text(encoding="utf-8"))

        self.intuition.step({"turn_features": feature_vec(3)})
        reloaded = IntuitionCortex(self.directory)
        self.assertTrue(torch.allclose(self.intuition.latent, reloaded.latent))
        previous_hidden = reloaded.latent.clone()
        intended = reloaded.model.advance(
            torch.tensor([feature_vec(5)], dtype=torch.float32), previous_hidden.unsqueeze(0)
        ).squeeze(0)
        reloaded.step({"turn_features": feature_vec(5)})
        self.assertTrue(torch.allclose(reloaded.latent, intended, atol=1e-6))

    def test_masked_multitask_training_versions_snapshots_and_replay(self) -> None:
        first = self.intuition.train(
            {
                "samples": [
                    sample(
                        "first",
                        1,
                        affect={"valence": -0.25, "arousal": 0.6, "curiosity": None},
                        voice={"directness": 0.7, "warmth": None},
                    )
                ]
            }
        )
        self.assertEqual(first["pre_version"], 0)
        self.assertEqual(first["post_version"], 1)
        self.assertEqual(first["trained_samples"], 1)
        self.assertIsNone(first["replay_loss_before"])
        self.assertTrue(self.intuition.weights_file.exists())
        self.assertTrue((self.intuition.snapshots_dir / "intuition_weights_v0.pt").exists())
        replay_after_first = self.intuition.replay_file.read_text(encoding="utf-8")
        self.assertEqual(len(self.intuition._read_replay()), 1)
        self.assertFalse(self.intuition.health()["cold_start"])

        second = self.intuition.train(
            {"samples": [sample("second", 2, affect={"curiosity": 0.1}, voice={})]}
        )
        self.assertEqual(second["pre_version"], 1)
        self.assertEqual(second["post_version"], 2)
        self.assertIsNotNone(second["replay_loss_before"])
        self.assertIsNotNone(second["replay_loss_after"])
        self.assertTrue((self.intuition.snapshots_dir / "intuition_weights_v1.pt").exists())
        self.assertEqual(len(self.intuition._read_replay()), 2)

        latent_before_rollback = self.intuition.latent.clone()
        rolled = self.intuition.rollback()
        self.assertTrue(rolled["ok"])
        self.assertEqual(rolled["weights_version"], 1)
        self.assertEqual(rolled["rolled_back_from"], 2)
        self.assertFalse(rolled["cold_start"])
        self.assertTrue(rolled["latent_retained"])
        self.assertTrue(torch.equal(latent_before_rollback, self.intuition.latent))
        self.assertEqual(self.intuition.replay_file.read_text(encoding="utf-8"), replay_after_first)
        self.assertFalse((self.intuition.snapshots_dir / "intuition_weights_v1.pt").exists())

        rolled_again = self.intuition.rollback()
        self.assertTrue(rolled_again["cold_start"])
        self.assertEqual(rolled_again["weights_version"], 0)
        self.assertTrue(torch.equal(latent_before_rollback, self.intuition.latent))
        with self.assertRaises(Exception):
            self.intuition.rollback()

    def test_instinct_feedback_and_head_weights_are_masked_loss_terms(self) -> None:
        payload = {
            "samples": [
                {
                    **sample("instinct-only", 3, affect=None, voice={}),
                    "targets": {"affect": {}, "voice": {}},
                    "head_weights": {"affect": 0, "voice": 0, "instinct": 1},
                    "instinct_feedback": [
                        {
                            "id": "skill_a",
                            "features": feature_vec(4, 192),
                            "label": 1.0,
                            "weight": 1.0,
                        },
                        {
                            "id": "skill_b",
                            "features": feature_vec(5, 192),
                            "label": 0.0,
                            "weight": 0.25,
                        },
                    ],
                }
            ]
        }
        result = self.intuition.train(payload)
        self.assertEqual(result["post_version"], 1)
        self.assertIsNotNone(result["loss"])
        self.assertTrue(math.isfinite(result["loss"]))

    def test_sleep_decays_and_uses_trained_input_projection_only_after_cold_start(self) -> None:
        self.intuition.step({"turn_features": feature_vec(7)})
        latent_before = self.intuition.latent.clone()
        cold = self.intuition.sleep(
            {"decay": 0.35, "afterglow_weight": 0.2, "rem_afterglow_vector": feature_vec(8, 192)}
        )
        self.assertFalse(cold["rem_afterglow_used"])
        self.assertTrue(torch.allclose(self.intuition.latent, latent_before * 0.35, atol=1e-6))

        self.intuition.train({"samples": [sample("sleep-train", 4)]})
        before = self.intuition.latent.clone()
        vector = torch.tensor(feature_vec(8, 192), dtype=torch.float32)
        with torch.inference_mode():
            expected = (
                0.4 * before
                + 0.3 * self.intuition.model.sleep_projection(vector)
            )
        result = self.intuition.sleep(
            {"decay": 0.4, "afterglow_weight": 0.3, "rem_afterglow_vector": vector.tolist()}
        )
        self.assertTrue(result["rem_afterglow_used"])
        self.assertTrue(torch.allclose(self.intuition.latent, expected, atol=1e-6))
        self.assertAlmostEqual(
            result["latent_norm_after"],
            round(float(torch.linalg.vector_norm(self.intuition.latent)), 6),
            places=5,
        )

    def test_http_routes_share_health_but_keep_versions_isolated(self) -> None:
        from fastapi.testclient import TestClient
        from server import create_app

        app = create_app(self.directory)
        with TestClient(app) as client:
            health = client.get("/health").json()
            self.assertEqual(health["weights_version"], 0)
            self.assertEqual(health["intuition"]["weights_version"], 0)
            self.assertTrue(health["intuition"]["cold_start"])
            step = client.post("/intuition/step", json={"turn_features": feature_vec(1)})
            self.assertEqual(step.status_code, 200, step.text)
            self.assertFalse(step.json()["instinct_scores"])
            self.assertEqual(health["weights_version"], 0)
            self.assertEqual(client.post("/intuition/rollback").status_code, 409)
            trained = client.post("/intuition/train", json={"samples": [sample("http", 1)]})
            self.assertEqual(trained.status_code, 200, trained.text)
            self.assertEqual(trained.json()["post_version"], 1)
            after = client.get("/health").json()
            self.assertEqual(after["weights_version"], 0)
            self.assertEqual(after["intuition"]["weights_version"], 1)
            self.assertFalse(after["intuition"]["cold_start"])
            slept = client.post(
                "/intuition/sleep",
                json={"decay": 0.35, "afterglow_weight": 0.2},
            )
            self.assertEqual(slept.status_code, 200, slept.text)
            self.assertTrue(slept.json()["ok"])
            self.assertEqual(client.post("/intuition/rollback").json()["weights_version"], 0)

    def test_invalid_step_and_train_payloads_raise_input_errors(self) -> None:
        from model import CortexInputError
        from intuition import validate_step_request, validate_train_request

        with self.assertRaises(CortexInputError):
            validate_step_request({"turn_features": [0.0] * (TURN_FEATURE_DIM - 1)})
        with self.assertRaises(CortexInputError):
            validate_step_request(
                {
                    "turn_features": feature_vec(1),
                    "instincts": [
                        {"id": "same", "features": feature_vec(2, 192)},
                        {"id": "same", "features": feature_vec(3, 192)},
                    ],
                }
            )
        with self.assertRaises(CortexInputError):
            validate_train_request(
                {"samples": [{"turn_features": feature_vec(1), "targets": {}, "instinct_feedback": []}]}
            )
        with self.assertRaises(CortexInputError):
            validate_train_request(
                {"samples": [sample("bad", 1, affect={"valence": 4})]}
            )


if __name__ == "__main__":
    unittest.main()
