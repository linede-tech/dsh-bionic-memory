"""Loopback-only HTTP service for the lightweight neural memory reranker."""

from __future__ import annotations

import argparse
import os
from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException

from model import (
    DEFAULT_BRANCH_ACTIVE_THRESHOLD,
    DEFAULT_EXPANSION_SAMPLE_THRESHOLD,
    DEFAULT_LOSS_REBOUND_RATIO,
    DEFAULT_REPLAY_LOSS_THRESHOLD,
    BranchLimitError,
    BranchNotFoundError,
    BranchStillActiveError,
    CortexInputError,
    ModelUnavailableError,
    NeuralCortex,
    RollbackUnavailableError,
)
from intuition import IntuitionCortex


DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 18765


def default_cortex_dir() -> Path:
    configured = os.environ.get("BIONIC_CORTEX_DIR", "").strip()
    if configured:
        return Path(configured).expanduser()
    return Path.home() / ".dsh" / "bionic-soul" / "cortex"


def _configured_number(value: Any, env_name: str, cast: Any, fallback: Any) -> Any:
    if value is not None:
        return cast(value)
    raw = os.environ.get(env_name, "").strip()
    if raw:
        try:
            return cast(raw)
        except ValueError:
            pass
    return fallback


def create_app(
    cortex_dir: str | os.PathLike[str] | None = None,
    *,
    expansion_sample_threshold: int | None = None,
    replay_loss_threshold: float | None = None,
    loss_rebound_ratio: float | None = None,
    branch_active_threshold: float | None = None,
) -> FastAPI:
    directory = Path(cortex_dir) if cortex_dir else default_cortex_dir()
    service = NeuralCortex(
        directory.expanduser(),
        expansion_sample_threshold=_configured_number(
            expansion_sample_threshold,
            "BIONIC_CORTEX_EXPANSION_SAMPLE_THRESHOLD",
            int,
            DEFAULT_EXPANSION_SAMPLE_THRESHOLD,
        ),
        replay_loss_threshold=_configured_number(
            replay_loss_threshold,
            "BIONIC_CORTEX_REPLAY_LOSS_THRESHOLD",
            float,
            DEFAULT_REPLAY_LOSS_THRESHOLD,
        ),
        loss_rebound_ratio=_configured_number(
            loss_rebound_ratio,
            "BIONIC_CORTEX_LOSS_REBOUND_RATIO",
            float,
            DEFAULT_LOSS_REBOUND_RATIO,
        ),
        branch_active_threshold=_configured_number(
            branch_active_threshold,
            "BIONIC_CORTEX_BRANCH_ACTIVE_THRESHOLD",
            float,
            DEFAULT_BRANCH_ACTIVE_THRESHOLD,
        ),
    )
    intuition = IntuitionCortex(directory.expanduser())
    app = FastAPI(
        title="dsh-bionic-memory neural-cortex",
        version="2.0-step1-micro-moe",
        docs_url="/docs",
        redoc_url=None,
    )
    app.state.cortex = service
    app.state.intuition = intuition

    def translated_call(function: Any, *args: Any) -> dict[str, Any]:
        try:
            return function(*args)
        except CortexInputError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        except ModelUnavailableError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc
        except RollbackUnavailableError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        except BranchLimitError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        except BranchNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except BranchStillActiveError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc

    @app.get("/")
    def root() -> dict[str, Any]:
        return {
            "ok": True,
            "service": "dsh-bionic-memory-neural-cortex",
            "health": "/health",
        }

    @app.get("/health")
    def health() -> dict[str, Any]:
        payload = service.health()
        payload["intuition"] = intuition.health()
        return payload

    @app.post("/rerank")
    def rerank(payload: dict[str, Any]) -> dict[str, Any]:
        return translated_call(service.rerank, payload)

    @app.post("/train")
    def train(payload: dict[str, Any]) -> dict[str, Any]:
        return translated_call(service.train, payload)

    @app.post("/rollback")
    def rollback() -> dict[str, Any]:
        return translated_call(service.rollback)

    @app.post("/expand")
    def expand(payload: dict[str, Any] | None = None) -> dict[str, Any]:
        body = payload if payload is not None else {}
        name = body.get("name")
        freeze_trunk = body.get("freeze_trunk", False)
        if name is not None and (not isinstance(name, str) or not name.strip()):
            raise HTTPException(status_code=422, detail="name must be a non-empty string")
        if not isinstance(freeze_trunk, bool):
            raise HTTPException(status_code=422, detail="freeze_trunk must be a boolean")
        return translated_call(service.expand_branch, name, freeze_trunk)

    @app.post("/prune")
    def prune(payload: dict[str, Any]) -> dict[str, Any]:
        branch_id = payload.get("branch_id")
        min_inactive_seconds = payload.get("min_inactive_seconds")
        return translated_call(service.prune_branch, branch_id, min_inactive_seconds)

    @app.post("/rem-dream")
    def rem_dream(payload: dict[str, Any]) -> dict[str, Any]:
        return translated_call(service.rem_dream, payload)

    @app.post("/intuition/step")
    def intuition_step(payload: dict[str, Any]) -> dict[str, Any]:
        return translated_call(intuition.step, payload)

    @app.post("/intuition/train")
    def intuition_train(payload: dict[str, Any]) -> dict[str, Any]:
        return translated_call(intuition.train, payload)

    @app.post("/intuition/sleep")
    def intuition_sleep(payload: dict[str, Any] | None = None) -> dict[str, Any]:
        return translated_call(intuition.sleep, payload)

    @app.post("/intuition/rollback")
    def intuition_rollback() -> dict[str, Any]:
        return translated_call(intuition.rollback)

    return app


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(
        description="Loopback neural memory reranker for dsh-bionic-memory"
    )
    parser.add_argument(
        "--cortex-dir",
        default=None,
        help="Runtime cortex directory (default: ~/.dsh/bionic-soul/cortex)",
    )
    parser.add_argument(
        "--port",
        type=int,
        default=int(os.environ.get("BIONIC_CORTEX_PORT", str(DEFAULT_PORT))),
        help="Port on 127.0.0.1 (default: 18765)",
    )
    parser.add_argument(
        "--host",
        default=os.environ.get("BIONIC_CORTEX_HOST", DEFAULT_HOST),
        help="Bind host (default: 127.0.0.1; use explicitly for non-loopback access)",
    )
    parser.add_argument(
        "--expansion-sample-threshold",
        type=int,
        default=None,
        help="Cumulative sample count before expansion suggestions (default: 2000)",
    )
    parser.add_argument(
        "--replay-loss-threshold",
        type=float,
        default=None,
        help="Post-train replay loss above which expansion is suggested (default: 0.7)",
    )
    parser.add_argument(
        "--loss-rebound-ratio",
        type=float,
        default=None,
        help="Replay-loss relative rebound that triggers a suggestion (default: 0.25)",
    )
    parser.add_argument(
        "--branch-active-threshold",
        type=float,
        default=None,
        help="Mean gate weight required to refresh a branch's last_active_at (default: 0.02)",
    )
    args = parser.parse_args(argv)

    import uvicorn

    directory = Path(args.cortex_dir).expanduser() if args.cortex_dir else default_cortex_dir()
    app = create_app(
        directory,
        expansion_sample_threshold=args.expansion_sample_threshold,
        replay_loss_threshold=args.replay_loss_threshold,
        loss_rebound_ratio=args.loss_rebound_ratio,
        branch_active_threshold=args.branch_active_threshold,
    )
    print(f"[neural-cortex] cortex dir: {directory.resolve()}", flush=True)
    print(f"[neural-cortex] listening on http://{args.host}:{args.port}", flush=True)
    uvicorn.run(app, host=args.host, port=args.port, log_level="info")


if __name__ == "__main__":
    main()
