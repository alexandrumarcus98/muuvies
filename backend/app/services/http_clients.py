"""Isolated persistent HTTP/2 connection pools for search/AI vs. seedbox telemetry."""

from __future__ import annotations

import asyncio
import http.cookiejar
import ipaddress
from typing import Any, Iterable, Optional, Tuple
import httpcore
import httpx

from backend.app.services.url_safety import _is_disallowed_ip

_search_client: Optional[httpx.AsyncClient] = None
_telemetry_client: Optional[httpx.AsyncClient] = None
_preview_client: Optional[httpx.AsyncClient] = None
_bound_loop: Optional[asyncio.AbstractEventLoop] = None


def _build_search_client() -> httpx.AsyncClient:
    return httpx.AsyncClient(
        http2=True,
        limits=httpx.Limits(
            max_connections=50, max_keepalive_connections=20, keepalive_expiry=30.0
        ),
        timeout=httpx.Timeout(connect=5.0, read=15.0, write=10.0, pool=5.0),
        follow_redirects=True,
    )


def _build_telemetry_client() -> httpx.AsyncClient:
    return httpx.AsyncClient(
        http2=True,
        limits=httpx.Limits(
            max_connections=30, max_keepalive_connections=15, keepalive_expiry=30.0
        ),
        timeout=httpx.Timeout(1.5),
        follow_redirects=True,
    )


def _assert_public_peer_stream(stream: Any) -> None:
    """Validate the connected TCP peer address before TLS/HTTP bytes are written."""
    peername = stream.get_extra_info("server_addr") or stream.get_extra_info("peername")
    if not isinstance(peername, (tuple, list)) or not peername:
        raise httpcore.ConnectError("Preview connection missing peer address.")
    addr_str = str(peername[0]).split("%", 1)[0]
    try:
        peer_ip = ipaddress.ip_address(addr_str)
    except ValueError as exc:
        raise httpcore.ConnectError("Invalid connected peer IP address.") from exc
    if _is_disallowed_ip(peer_ip):
        raise httpcore.ConnectError(
            "Preview connection resolved to a disallowed internal IP address."
        )


class _SSRFSafeNetworkBackend(httpcore.AsyncNetworkBackend):
    """Wrap an httpcore network backend to reject private/internal peers immediately on TCP connect."""

    def __init__(self, inner: httpcore.AsyncNetworkBackend) -> None:
        self._inner = inner

    async def connect_tcp(
        self,
        host: str,
        port: int,
        timeout: Optional[float] = None,
        local_address: Optional[str] = None,
        socket_options: Optional[Iterable[Any]] = None,
    ) -> httpcore.AsyncNetworkStream:
        stream = await self._inner.connect_tcp(
            host=host,
            port=port,
            timeout=timeout,
            local_address=local_address,
            socket_options=socket_options,
        )
        try:
            _assert_public_peer_stream(stream)
        except Exception:
            await stream.aclose()
            raise
        return stream

    async def connect_unix_socket(
        self,
        path: str,
        timeout: Optional[float] = None,
        socket_options: Optional[Iterable[Any]] = None,
    ) -> httpcore.AsyncNetworkStream:
        raise httpcore.ConnectError("Unix socket connections are disallowed.")

    async def sleep(self, seconds: float) -> None:
        await self._inner.sleep(seconds)


def _build_preview_transport(limits: httpx.Limits) -> httpx.AsyncHTTPTransport:
    """Build an AsyncHTTPTransport whose connection pool checks peer IPs before sending bytes."""
    transport = httpx.AsyncHTTPTransport(http2=True, limits=limits, trust_env=False)
    pool = getattr(transport, "_pool", None)
    inner_backend = getattr(pool, "_network_backend", None)
    if inner_backend is not None and not isinstance(
        inner_backend, _SSRFSafeNetworkBackend
    ):
        pool._network_backend = _SSRFSafeNetworkBackend(inner_backend)
    return transport


def _build_preview_client(
    *,
    transport: Optional[httpx.AsyncBaseTransport] = None,
) -> httpx.AsyncClient:
    """Cookie-refusing, non-redirecting pool for Adult Vault preview fetches."""
    limits = httpx.Limits(
        max_connections=20, max_keepalive_connections=10, keepalive_expiry=30.0
    )
    resolved_transport = (
        transport if transport is not None else _build_preview_transport(limits)
    )
    client = httpx.AsyncClient(
        http2=True,
        limits=limits,
        timeout=httpx.Timeout(connect=4.0, read=6.0, write=5.0, pool=5.0),
        follow_redirects=False,
        trust_env=False,
        transport=resolved_transport,
    )
    # Attach policy after AsyncClient init (AsyncClient copies a passed CookieJar and resets policy).
    client.cookies.jar.set_policy(
        http.cookiejar.DefaultCookiePolicy(allowed_domains=[])
    )
    return client


def _current_running_loop() -> Optional[asyncio.AbstractEventLoop]:
    try:
        return asyncio.get_running_loop()
    except RuntimeError:
        return None


def _ensure_loop_match() -> None:
    """Discard stale clients bound to a closed or different event loop (e.g. per-test loops)."""
    global _search_client, _telemetry_client, _preview_client, _bound_loop
    loop = _current_running_loop()
    if _bound_loop is not None and (loop is not _bound_loop or _bound_loop.is_closed()):
        _search_client = None
        _telemetry_client = None
        _preview_client = None
    _bound_loop = loop


async def init_http_clients() -> Tuple[httpx.AsyncClient, httpx.AsyncClient]:
    """Initialize global pooled HTTP clients during FastAPI startup."""
    global _search_client, _telemetry_client, _preview_client, _bound_loop
    _ensure_loop_match()
    if _search_client is None or _search_client.is_closed:
        _search_client = _build_search_client()
    if _telemetry_client is None or _telemetry_client.is_closed:
        _telemetry_client = _build_telemetry_client()
    if _preview_client is None or _preview_client.is_closed:
        _preview_client = _build_preview_client()
    _bound_loop = _current_running_loop()
    return _search_client, _telemetry_client


async def close_http_clients() -> None:
    """Gracefully close pooled HTTP clients on FastAPI shutdown."""
    global _search_client, _telemetry_client, _preview_client, _bound_loop
    loop = _current_running_loop()
    can_aclose = _bound_loop is None or (
        _bound_loop is loop and not _bound_loop.is_closed()
    )

    if _search_client is not None and not _search_client.is_closed and can_aclose:
        try:
            await _search_client.aclose()
        except RuntimeError:
            pass
    _search_client = None

    if _telemetry_client is not None and not _telemetry_client.is_closed and can_aclose:
        try:
            await _telemetry_client.aclose()
        except RuntimeError:
            pass
    _telemetry_client = None

    if _preview_client is not None and not _preview_client.is_closed and can_aclose:
        try:
            await _preview_client.aclose()
        except RuntimeError:
            pass
    _preview_client = None
    _bound_loop = None


def get_search_client() -> httpx.AsyncClient:
    """Return the shared HTTP/2 search/AI pool, initializing lazily in tests if needed."""
    global _search_client
    _ensure_loop_match()
    if _search_client is None or _search_client.is_closed:
        _search_client = _build_search_client()
    return _search_client


def get_telemetry_client() -> httpx.AsyncClient:
    """Return the shared short-timeout HTTP/2 telemetry/queue pool."""
    global _telemetry_client
    _ensure_loop_match()
    if _telemetry_client is None or _telemetry_client.is_closed:
        _telemetry_client = _build_telemetry_client()
    return _telemetry_client


def get_preview_client() -> httpx.AsyncClient:
    """Return the shared cookie-refusing, non-redirecting Adult Vault preview pool."""
    global _preview_client
    _ensure_loop_match()
    if _preview_client is None or _preview_client.is_closed:
        _preview_client = _build_preview_client()
    return _preview_client
