"""Allowlist rules, SSRF-safe URL checks, caches, and rate limits for Adult Vault previews."""

from __future__ import annotations

import asyncio
import ipaddress
import json
import logging
import time
from collections import OrderedDict, deque
from typing import Any
from urllib.parse import urlparse

from backend.app.config import settings
from backend.app.services.url_safety import (
    has_control_chars,
)

logger = logging.getLogger("muuvies.adult_preview")


def _get_preview_sources() -> dict[str, dict[str, Any]]:
    """Parse configured ADULT_PREVIEW_SOURCES_JSON mapping indexer names to host/parser rules."""
    raw = (settings.ADULT_PREVIEW_SOURCES_JSON or "").strip()
    if not raw:
        return {}
    try:
        parsed = json.loads(raw)
    except Exception:
        return {}
    if not isinstance(parsed, dict):
        return {}
    sources: dict[str, dict[str, Any]] = {}
    for name, cfg in parsed.items():
        canon = str(name or "").strip()
        if not canon or not isinstance(cfg, dict):
            continue
        raw_hosts = cfg.get("hosts") or []
        hosts = frozenset(str(h).strip().rstrip(".").lower() for h in raw_hosts if str(h).strip())
        sources[canon] = {
            "hosts": hosts,
            "parser": str(cfg.get("parser") or "gallery").strip().lower(),
            "cover_hint": str(cfg.get("cover_hint") or "").strip().lower(),
            "shot_hint": str(cfg.get("shot_hint") or "").strip().lower(),
            "poster_fallback": bool(cfg.get("poster_fallback", False)),
        }
    return sources


def _parse_exact_hosts(raw: str | None) -> frozenset[str]:
    return frozenset(h.strip().rstrip(".").lower() for h in (raw or "").split(",") if h.strip())


def _parse_subdomain_hosts(raw: str | None) -> tuple[str, ...]:
    return tuple(h.strip().rstrip(".").lower() for h in (raw or "").split(",") if h.strip())


def _get_image_exact_hosts() -> frozenset[str]:
    return _parse_exact_hosts(settings.ADULT_PREVIEW_IMAGE_HOSTS)


def _get_image_subdomain_hosts() -> tuple[str, ...]:
    return _parse_subdomain_hosts(settings.ADULT_PREVIEW_IMAGE_SUBDOMAIN_HOSTS)


def _get_viewer_exact_hosts() -> frozenset[str]:
    return _parse_exact_hosts(settings.ADULT_PREVIEW_VIEWER_HOSTS)


def _get_viewer_subdomain_hosts() -> tuple[str, ...]:
    return _parse_subdomain_hosts(settings.ADULT_PREVIEW_VIEWER_SUBDOMAIN_HOSTS)


def get_preview_privacy_hosts() -> tuple[str, ...]:
    """Return all configured page, image, and viewer hosts that must be scrubbed from telemetry."""
    hosts: list[str] = []
    for cfg in _get_preview_sources().values():
        hosts.extend(sorted(cfg["hosts"]))
    hosts.extend(sorted(_get_image_exact_hosts()))
    hosts.extend(_get_image_subdomain_hosts())
    hosts.extend(sorted(_get_viewer_exact_hosts()))
    hosts.extend(_get_viewer_subdomain_hosts())
    return tuple(dict.fromkeys(h for h in hosts if h))


def is_auto_preview_indexer(indexer: str | None) -> bool:
    """Return True if auto-tracker previews are enabled and indexer isn't explicitly configured."""
    return (
        bool(settings.ADULT_PREVIEW_AUTO_TRACKERS)
        and bool((indexer or "").strip())
        and canonical_preview_indexer(indexer) is None
    )


def resolve_effective_preview_indexer(indexer: str | None) -> str | None:
    """Return canonical configured indexer name, or raw name when ADULT_PREVIEW_AUTO_TRACKERS is on."""
    canon = canonical_preview_indexer(indexer)
    if canon is not None:
        return canon
    if is_auto_preview_indexer(indexer):
        return (indexer or "").strip()
    return None


def supports_poster_fallback(indexer: str | None) -> bool:
    """Return True if the preview indexer allows falling back to poster_url."""
    canon = canonical_preview_indexer(indexer)
    if canon is not None:
        return bool(_get_preview_sources().get(canon, {}).get("poster_fallback", False))
    return is_auto_preview_indexer(indexer)


MAX_PREVIEW_PAGE_BYTES = 2 * 1024 * 1024
MAX_PREVIEW_IMAGE_BYTES = 2 * 1024 * 1024
MIN_PREVIEW_IMAGE_BYTES = 4 * 1024
PAGE_TIMEOUT_SECONDS = 6.0
IMAGE_TIMEOUT_SECONDS = 5.0
MAX_REDIRECT_HOPS = 5
MAX_PREVIEW_IMAGES = 5

PREVIEW_CACHE_TTL_SECONDS = 900
MAX_LIST_CACHE_ENTRIES = 200
MAX_IMAGE_CACHE_BYTES = 32 * 1024 * 1024

RATE_LIMIT_MAX_PREVIEWS = 30
RATE_LIMIT_WINDOW_SECONDS = 600
MAX_RATE_LIMIT_SESSIONS = 512
MAX_CONCURRENT_FETCHES_PER_SESSION = 3

_BROWSER_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)


class PreviewError(Exception):
    """Base error for adult preview failures."""


class PreviewNotFoundError(PreviewError):
    """Requested preview payload or host is unavailable/disallowed (maps to 404)."""


class PreviewBlockedError(PreviewError):
    """Outbound URL/redirect failed host or SSRF validation."""


class PreviewTooLargeError(PreviewError):
    """Upstream page or image exceeded the 2 MB cap."""


class PreviewInvalidImageError(PreviewError):
    """Image was smaller than 4 KB (icon/smiley/tracker spacer)."""


class PreviewUnsupportedMediaError(PreviewError):
    """Bytes did not match JPEG, PNG, or WebP magic headers."""


class PreviewRateLimitError(PreviewError):
    """Per-session preview budget exceeded."""


class PreviewUpstreamError(PreviewError):
    """Transient network error or non-200 response from upstream host."""


# In-memory caches & limits (never persisted to data/ or SQLite).
_list_cache: OrderedDict[tuple[str, str], tuple[float, list[dict[str, str]]]] = OrderedDict()
_viewer_cache: OrderedDict[str, tuple[float, str]] = OrderedDict()
_image_cache: OrderedDict[str, tuple[float, str, bytes]] = OrderedDict()
_image_cache_bytes = 0
_rate_limit_windows: OrderedDict[str, deque[float]] = OrderedDict()
_session_semaphores: dict[str, asyncio.Semaphore] = {}
_semaphore_loop: asyncio.AbstractEventLoop | None = None


def clear_preview_caches() -> None:
    """Clear all in-memory preview caches, rate limits, and semaphores (primarily for tests)."""
    global _image_cache_bytes, _semaphore_loop
    _list_cache.clear()
    _viewer_cache.clear()
    _image_cache.clear()
    _image_cache_bytes = 0
    _rate_limit_windows.clear()
    _session_semaphores.clear()
    _semaphore_loop = None


def _get_session_semaphore(session_key: str) -> asyncio.Semaphore:
    global _semaphore_loop
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        loop = None
    if _semaphore_loop is not loop or (loop is not None and loop.is_closed()):
        _session_semaphores.clear()
        _semaphore_loop = loop

    key = session_key or "_anon"
    sem = _session_semaphores.get(key)
    if sem is None:
        if len(_session_semaphores) >= MAX_RATE_LIMIT_SESSIONS:
            oldest = next(iter(_session_semaphores))
            _session_semaphores.pop(oldest, None)
        sem = asyncio.Semaphore(MAX_CONCURRENT_FETCHES_PER_SESSION)
        _session_semaphores[key] = sem
    return sem


def _enforce_preview_rate_limit(session_key: str) -> None:
    now = time.monotonic()
    key = session_key or "_anon"
    window = _rate_limit_windows.get(key)
    if window is None:
        if len(_rate_limit_windows) >= MAX_RATE_LIMIT_SESSIONS:
            _rate_limit_windows.popitem(last=False)
        window = deque()
        _rate_limit_windows[key] = window
    else:
        _rate_limit_windows.move_to_end(key)

    cutoff = now - RATE_LIMIT_WINDOW_SECONDS
    while window and window[0] <= cutoff:
        window.popleft()

    if len(window) >= RATE_LIMIT_MAX_PREVIEWS:
        raise PreviewRateLimitError("Too many preview requests. Try again shortly.")
    window.append(now)


def canonical_preview_indexer(indexer: str | None) -> str | None:
    """Normalize an indexer name against configured ADULT_PREVIEW_SOURCES_JSON entries."""
    low = (indexer or "").strip().lower()
    if not low:
        return None
    for canon in _get_preview_sources():
        if canon.lower() in low:
            return canon
    return None


def _extract_safe_http_host(url: str) -> str | None:
    raw = (url or "").strip()
    if not raw or has_control_chars(raw):
        return None
    try:
        parsed = urlparse(raw)
    except ValueError:
        return None
    if (parsed.scheme or "").lower() not in ("http", "https"):
        return None
    if parsed.username is not None or parsed.password is not None:
        return None
    host = (parsed.hostname or "").rstrip(".").lower()
    if not host:
        return None
    try:
        ipaddress.ip_address(host)
        return None
    except ValueError:
        pass
    try:
        if parsed.port is not None and parsed.port not in (80, 443):
            return None
    except ValueError:
        return None
    return host


def is_allowed_page_url(url: str, indexer: str) -> bool:
    """Return True if url is HTTP(S) on the page host allowlist (or auto-tracker public host)."""
    canon = canonical_preview_indexer(indexer)
    if canon is not None:
        host = _extract_safe_http_host(url)
        if not host:
            return False
        allowed_hosts = _get_preview_sources().get(canon, {}).get("hosts") or frozenset()
        return host in allowed_hosts
    if is_auto_preview_indexer(indexer):
        return _is_public_auto_host(url)
    return False


def _is_host_in_allowlist(
    url: str,
    exact_hosts: frozenset[str],
    subdomain_hosts: tuple[str, ...],
) -> bool:
    """Return True if url's host matches exact_hosts or equals/is a subdomain of subdomain_hosts."""
    if not exact_hosts and not subdomain_hosts:
        return False
    host = _extract_safe_http_host(url)
    if not host:
        return False
    if host in exact_hosts:
        return True
    return any(host == base or host.endswith(f".{base}") for base in subdomain_hosts)


_NON_PUBLIC_HOST_SUFFIXES = (
    ".localhost",
    ".local",
    ".internal",
    ".lan",
    ".home",
    ".arpa",
    ".test",
    ".invalid",
)


def _is_public_auto_host(url: str, *, exclude_source_hosts: bool = False) -> bool:
    """Return True for non-local, multi-label public hostnames when auto-public-images is enabled."""
    host = _extract_safe_http_host(url)
    if not host or host == "localhost" or "." not in host:
        return False
    if any(host.endswith(suffix) for suffix in _NON_PUBLIC_HOST_SUFFIXES):
        return False
    if exclude_source_hosts:
        for cfg in _get_preview_sources().values():
            if host in (cfg.get("hosts") or frozenset()):
                return False
    return True


def is_allowed_image_url(url: str) -> bool:
    """Return True if url is HTTP(S) on an allowlisted (or auto-public) image CDN host."""
    if _is_host_in_allowlist(url, _get_image_exact_hosts(), _get_image_subdomain_hosts()):
        return True
    if bool(settings.ADULT_PREVIEW_AUTO_PUBLIC_IMAGES):
        return _is_public_auto_host(url)
    return False


def is_allowed_viewer_url(url: str) -> bool:
    """Return True if url is HTTP(S) on an allowlisted (or auto-public) image-viewer page host."""
    if _is_host_in_allowlist(url, _get_viewer_exact_hosts(), _get_viewer_subdomain_hosts()):
        return True
    if bool(settings.ADULT_PREVIEW_AUTO_PUBLIC_IMAGES):
        return _is_public_auto_host(url, exclude_source_hosts=True)
    return False


def sniff_image_mime(data: bytes) -> str | None:
    """Sniff JPEG, PNG, or WebP from magic bytes (ignores response Content-Type)."""
    if len(data) >= 3 and data[:3] == b"\xff\xd8\xff":
        return "image/jpeg"
    if len(data) >= 8 and data[:8] == b"\x89PNG\r\n\x1a\n":
        return "image/png"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    return None


_VOID_HTML_TAGS = frozenset(
    {
        "area",
        "base",
        "br",
        "col",
        "embed",
        "hr",
        "img",
        "input",
        "link",
        "meta",
        "param",
        "source",
        "track",
        "wbr",
    }
)


def _get_cached_viewer_image(viewer_url: str) -> str | None:
    entry = _viewer_cache.get(viewer_url)
    if entry is None:
        return None
    expires_at, img_url = entry
    if expires_at <= time.monotonic():
        _viewer_cache.pop(viewer_url, None)
        return None
    _viewer_cache.move_to_end(viewer_url)
    return img_url


def _set_cached_viewer_image(viewer_url: str, img_url: str) -> None:
    _viewer_cache[viewer_url] = (
        time.monotonic() + PREVIEW_CACHE_TTL_SECONDS,
        img_url,
    )
    _viewer_cache.move_to_end(viewer_url)
    while len(_viewer_cache) > MAX_LIST_CACHE_ENTRIES:
        _viewer_cache.popitem(last=False)


def _get_cached_list(cache_key: tuple[str, str]) -> list[dict[str, str]] | None:
    entry = _list_cache.get(cache_key)
    if entry is None:
        return None
    expires_at, images = entry
    if expires_at <= time.monotonic():
        _list_cache.pop(cache_key, None)
        return None
    _list_cache.move_to_end(cache_key)
    return [dict(img) for img in images]


def _set_cached_list(cache_key: tuple[str, str], images: list[dict[str, str]]) -> None:
    _list_cache[cache_key] = (
        time.monotonic() + PREVIEW_CACHE_TTL_SECONDS,
        [dict(img) for img in images],
    )
    _list_cache.move_to_end(cache_key)
    while len(_list_cache) > MAX_LIST_CACHE_ENTRIES:
        _list_cache.popitem(last=False)


def _get_cached_image(img_url: str) -> tuple[bytes, str] | None:
    global _image_cache_bytes
    entry = _image_cache.get(img_url)
    if entry is None:
        return None
    expires_at, mime, data = entry
    if expires_at <= time.monotonic():
        _image_cache.pop(img_url, None)
        _image_cache_bytes = max(0, _image_cache_bytes - len(data))
        return None
    _image_cache.move_to_end(img_url)
    return data, mime


def _set_cached_image(img_url: str, data: bytes, mime: str) -> None:
    global _image_cache_bytes
    size = len(data)
    if size > MAX_IMAGE_CACHE_BYTES:
        return
    old = _image_cache.pop(img_url, None)
    if old is not None:
        _image_cache_bytes = max(0, _image_cache_bytes - len(old[2]))
    while _image_cache and (_image_cache_bytes + size > MAX_IMAGE_CACHE_BYTES):
        _, (_, _, evicted) = _image_cache.popitem(last=False)
        _image_cache_bytes = max(0, _image_cache_bytes - len(evicted))
    _image_cache[img_url] = (time.monotonic() + PREVIEW_CACHE_TTL_SECONDS, mime, data)
    _image_cache_bytes += size
