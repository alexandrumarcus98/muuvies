import asyncio

import pytest

from backend.app.services import loop_supervisor


@pytest.mark.asyncio
async def test_supervise_loop_records_error_backoff_success_and_clean_cancel(monkeypatch):
    loop_supervisor.reset_loop_statuses()

    captured = []
    monkeypatch.setattr(loop_supervisor.sentry_sdk, "capture_exception", lambda exc: captured.append(exc))

    sleep_calls = []
    real_sleep = asyncio.sleep

    async def fake_sleep(delay: float) -> None:
        sleep_calls.append(delay)
        if len(sleep_calls) >= 2:
            await real_sleep(0.05)

    monkeypatch.setattr(loop_supervisor.asyncio, "sleep", fake_sleep)

    attempts = 0
    succeeded = asyncio.Event()

    async def flaky_step() -> None:
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            raise RuntimeError("boom-step")
        succeeded.set()

    task = asyncio.create_task(
        loop_supervisor.supervise_loop(
            "test_loop",
            flaky_step,
            interval_seconds=10.0,
            base_backoff_seconds=2.0,
            max_backoff_seconds=8.0,
        )
    )

    await asyncio.wait_for(succeeded.wait(), timeout=2.0)
    sanitized = loop_supervisor.get_loop_statuses()["test_loop"]
    assert sanitized.last_error == "RuntimeError"

    statuses = loop_supervisor.get_loop_statuses(include_error_details=True)
    st = statuses["test_loop"]
    assert st.running is True
    assert st.restart_count == 1
    assert st.consecutive_failures == 0
    assert st.last_error == "RuntimeError: boom-step"
    assert st.last_error_at is not None
    assert st.last_success_at is not None
    assert len(captured) == 1
    assert sleep_calls[0] == 2.0

    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task

    assert loop_supervisor.get_loop_statuses()["test_loop"].running is False
