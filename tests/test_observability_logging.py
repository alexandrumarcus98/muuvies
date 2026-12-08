import json
import logging

import pytest
from httpx import ASGITransport, AsyncClient

from backend.app.main import app
from backend.app.observability import JsonLogFormatter, reset_request_id, set_request_id


def test_json_log_formatter_includes_request_id():
    formatter = JsonLogFormatter()
    token = set_request_id("req-abc-123")
    try:
        record = logging.LogRecord(
            name="muuvies.test",
            level=logging.INFO,
            pathname=__file__,
            lineno=1,
            msg="hello %s",
            args=("world",),
            exc_info=None,
        )
        parsed = json.loads(formatter.format(record))
        assert parsed["level"] == "INFO"
        assert parsed["logger"] == "muuvies.test"
        assert parsed["request_id"] == "req-abc-123"
        assert parsed["message"] == "hello world"
        assert "ts" in parsed
    finally:
        reset_request_id(token)


@pytest.mark.asyncio
async def test_request_id_header_generated_and_propagated():
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        res_auto = await client.get("/api/health")
        assert res_auto.status_code == 200
        auto_id = res_auto.headers.get("X-Request-ID")
        assert auto_id and len(auto_id) >= 8

        res_echo = await client.get("/api/health", headers={"X-Request-ID": "trace-custom-42"})
        assert res_echo.status_code == 200
        assert res_echo.headers.get("X-Request-ID") == "trace-custom-42"


def test_scrub_log_path_redacts_stream_and_vault_tokens():
    from backend.app.middleware.request_id import _scrub_log_path

    assert _scrub_log_path("/api/stream/file/secret-tok") == "/api/stream/file/[REDACTED]"
    assert _scrub_log_path("/api/stream/hls/secret-tok/index.m3u8") == "/api/stream/hls/[REDACTED]"
    assert _scrub_log_path("/api/vault/x/preview/secret-tok") == "/api/vault/x/[REDACTED]"
    assert _scrub_log_path("/api/health") == "/api/health"
