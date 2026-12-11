"""Pure ASGI middleware attaching X-Request-ID and emitting structured HTTP request logs."""

from __future__ import annotations

import logging
import re
import time
import uuid

from starlette.types import ASGIApp, Message, Receive, Scope, Send

from backend.app.observability import reset_request_id, set_request_id

_http_logger = logging.getLogger("muuvies.http")
_SAFE_REQ_ID_RE = re.compile(r"^[A-Za-z0-9._-]{1,64}$")


def _extract_or_create_request_id(scope: Scope) -> str:
    for raw_name, raw_val in scope.get("headers") or ():
        if raw_name.lower() == b"x-request-id":
            candidate = raw_val.decode("latin-1").strip()
            if _SAFE_REQ_ID_RE.fullmatch(candidate):
                return candidate
            break
    return uuid.uuid4().hex[:16]


def _scrub_log_path(path: str) -> str:
    if path.startswith("/api/vault/x/"):
        return "/api/vault/x/[REDACTED]"
    if path.startswith("/api/adult-preview/"):
        return "/api/adult-preview/[REDACTED]"
    if path.startswith("/api/stream/file/"):
        return "/api/stream/file/[REDACTED]"
    if path.startswith("/api/stream/hls/"):
        return "/api/stream/hls/[REDACTED]"
    if path.startswith("/api/stream/subtitles/"):
        return "/api/stream/subtitles/[REDACTED]"
    return path


class RequestIDMiddleware:
    """Propagate/generate X-Request-ID, bind ContextVar, and log request completion once."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        req_id = _extract_or_create_request_id(scope)
        token = set_request_id(req_id)
        start = time.perf_counter()
        status_code = 500

        async def send_with_request_id(message: Message) -> None:
            nonlocal status_code
            if message["type"] == "http.response.start":
                status_code = int(message.get("status", 500))
                headers = [(k, v) for k, v in (message.get("headers") or []) if k.lower() != b"x-request-id"]
                headers.append((b"x-request-id", req_id.encode("ascii")))
                message["headers"] = headers
            await send(message)

        try:
            await self.app(scope, receive, send_with_request_id)
        finally:
            duration_ms = round((time.perf_counter() - start) * 1000.0, 2)
            method = str(scope.get("method") or "GET")
            path = _scrub_log_path(str(scope.get("path") or "/"))
            _http_logger.info("%s %s -> %d (%.2fms)", method, path, status_code, duration_ms)
            reset_request_id(token)
