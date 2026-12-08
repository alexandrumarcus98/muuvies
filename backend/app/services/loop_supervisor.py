"""Unified supervision wrapper for lifespan background loops."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime
from typing import Any

import sentry_sdk

from backend.app.schemas import BackgroundLoopStatus

logger = logging.getLogger("muuvies.loop_supervisor")

_LOOP_STATES: dict[str, dict[str, Any]] = {}


def _now_iso() -> str:
    return datetime.now(UTC).isoformat()


def get_loop_statuses(*, include_error_details: bool = False) -> dict[str, BackgroundLoopStatus]:
    """Return a snapshot of all registered supervised background loops."""
    return {
        name: BackgroundLoopStatus(
            name=name,
            running=bool(state.get("running", False)),
            last_success_at=state.get("last_success_at"),
            last_error_at=state.get("last_error_at"),
            last_error=(state.get("last_error") if include_error_details else state.get("last_error_type")),
            restart_count=int(state.get("restart_count", 0)),
            consecutive_failures=int(state.get("consecutive_failures", 0)),
        )
        for name, state in _LOOP_STATES.items()
    }


def reset_loop_statuses() -> None:
    """Clear recorded loop state (intended for unit tests)."""
    _LOOP_STATES.clear()


async def supervise_loop(
    name: str,
    step_fn: Callable[[], Awaitable[Any]],
    *,
    interval_seconds: float,
    initial_delay_seconds: float = 0.0,
    base_backoff_seconds: float = 5.0,
    max_backoff_seconds: float = 300.0,
) -> None:
    """Run ``step_fn`` periodically with Sentry reporting, exponential backoff, and clean cancellation."""
    state: dict[str, Any] = {
        "running": True,
        "last_success_at": None,
        "last_error_at": None,
        "last_error": None,
        "last_error_type": None,
        "restart_count": 0,
        "consecutive_failures": 0,
    }
    _LOOP_STATES[name] = state

    try:
        if initial_delay_seconds > 0:
            await asyncio.sleep(initial_delay_seconds)

        while True:
            try:
                await step_fn()
                state["last_success_at"] = _now_iso()
                state["consecutive_failures"] = 0
                await asyncio.sleep(interval_seconds)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                state["consecutive_failures"] = int(state["consecutive_failures"]) + 1
                state["restart_count"] = int(state["restart_count"]) + 1
                state["last_error_at"] = _now_iso()
                state["last_error_type"] = type(exc).__name__
                state["last_error"] = f"{type(exc).__name__}: {exc}"[:300]
                logger.exception(
                    "Background loop '%s' failed (consecutive=%d, restarts=%d)",
                    name,
                    state["consecutive_failures"],
                    state["restart_count"],
                )
                sentry_sdk.capture_exception(exc)
                exp = min(max(int(state["consecutive_failures"]) - 1, 0), 30)
                delay = min(
                    float(max_backoff_seconds),
                    float(base_backoff_seconds) * (2**exp),
                )
                await asyncio.sleep(delay)
    finally:
        state["running"] = False
