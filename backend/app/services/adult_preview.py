"""Bounded, cookie-less, SSRF-hardened Adult Vault pre-download preview fetcher."""

from __future__ import annotations

import asyncio
import ipaddress
import json
import logging
import math
import re
import time
from collections import OrderedDict, deque
from html.parser import HTMLParser
from typing import Any, Callable, Deque, Dict, List, Optional, Tuple
from urllib.parse import urljoin, urlparse

import httpx

from backend.app.config import settings
from backend.app.services.http_clients import get_preview_client
from backend.app.services.url_safety import (
    _is_disallowed_ip,
    has_control_chars,
    validate_download_url,
)

logger = logging.getLogger("muuvies.adult_preview")


def _get_preview_sources() -> Dict[str, Dict[str, Any]]:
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
    sources: Dict[str, Dict[str, Any]] = {}
    for name, cfg in parsed.items():
        canon = str(name or "").strip()
        if not canon or not isinstance(cfg, dict):
            continue
        raw_hosts = cfg.get("hosts") or []
        hosts = frozenset(
            str(h).strip().rstrip(".").lower() for h in raw_hosts if str(h).strip()
        )
        sources[canon] = {
            "hosts": hosts,
            "parser": str(cfg.get("parser") or "gallery").strip().lower(),
            "cover_hint": str(cfg.get("cover_hint") or "").strip().lower(),
            "shot_hint": str(cfg.get("shot_hint") or "").strip().lower(),
            "poster_fallback": bool(cfg.get("poster_fallback", False)),
        }
    return sources


def _parse_exact_hosts(raw: Optional[str]) -> frozenset[str]:
    return frozenset(
        h.strip().rstrip(".").lower() for h in (raw or "").split(",") if h.strip()
    )


def _parse_subdomain_hosts(raw: Optional[str]) -> Tuple[str, ...]:
    return tuple(
        h.strip().rstrip(".").lower() for h in (raw or "").split(",") if h.strip()
    )


def _get_image_exact_hosts() -> frozenset[str]:
    return _parse_exact_hosts(settings.ADULT_PREVIEW_IMAGE_HOSTS)


def _get_image_subdomain_hosts() -> Tuple[str, ...]:
    return _parse_subdomain_hosts(settings.ADULT_PREVIEW_IMAGE_SUBDOMAIN_HOSTS)


def _get_viewer_exact_hosts() -> frozenset[str]:
    return _parse_exact_hosts(settings.ADULT_PREVIEW_VIEWER_HOSTS)


def _get_viewer_subdomain_hosts() -> Tuple[str, ...]:
    return _parse_subdomain_hosts(settings.ADULT_PREVIEW_VIEWER_SUBDOMAIN_HOSTS)


def get_preview_privacy_hosts() -> Tuple[str, ...]:
    """Return all configured page, image, and viewer hosts that must be scrubbed from telemetry."""
    hosts: list[str] = []
    for cfg in _get_preview_sources().values():
        hosts.extend(sorted(cfg["hosts"]))
    hosts.extend(sorted(_get_image_exact_hosts()))
    hosts.extend(_get_image_subdomain_hosts())
    hosts.extend(sorted(_get_viewer_exact_hosts()))
    hosts.extend(_get_viewer_subdomain_hosts())
    return tuple(dict.fromkeys(h for h in hosts if h))


def supports_poster_fallback(indexer: Optional[str]) -> bool:
    """Return True if the canonical preview indexer allows falling back to poster_url."""
    canon = canonical_preview_indexer(indexer)
    if canon is None:
        return False
    return bool(_get_preview_sources().get(canon, {}).get("poster_fallback", False))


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
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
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
_list_cache: "OrderedDict[Tuple[str, str], Tuple[float, List[Dict[str, str]]]]" = (
    OrderedDict()
)
_viewer_cache: "OrderedDict[str, Tuple[float, str]]" = OrderedDict()
_image_cache: "OrderedDict[str, Tuple[float, str, bytes]]" = OrderedDict()
_image_cache_bytes = 0
_rate_limit_windows: "OrderedDict[str, Deque[float]]" = OrderedDict()
_session_semaphores: Dict[str, asyncio.Semaphore] = {}
_semaphore_loop: Optional[asyncio.AbstractEventLoop] = None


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


def canonical_preview_indexer(indexer: Optional[str]) -> Optional[str]:
    """Normalize an indexer name against configured ADULT_PREVIEW_SOURCES_JSON entries."""
    low = (indexer or "").strip().lower()
    if not low:
        return None
    for canon in _get_preview_sources():
        if canon.lower() in low:
            return canon
    return None


def _extract_safe_http_host(url: str) -> Optional[str]:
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
    """Return True if url is HTTP(S) on the strict page host allowlist for indexer."""
    canon = canonical_preview_indexer(indexer)
    if canon is None:
        return False
    host = _extract_safe_http_host(url)
    if not host:
        return False
    allowed_hosts = _get_preview_sources().get(canon, {}).get("hosts") or frozenset()
    return host in allowed_hosts


def _is_host_in_allowlist(
    url: str,
    exact_hosts: frozenset[str],
    subdomain_hosts: Tuple[str, ...],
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


def is_allowed_image_url(url: str) -> bool:
    """Return True if url is HTTP(S) on an allowlisted image CDN host."""
    return _is_host_in_allowlist(
        url, _get_image_exact_hosts(), _get_image_subdomain_hosts()
    )


def is_allowed_viewer_url(url: str) -> bool:
    """Return True if url is HTTP(S) on an allowlisted image-viewer page host."""
    return _is_host_in_allowlist(
        url, _get_viewer_exact_hosts(), _get_viewer_subdomain_hosts()
    )


def sniff_image_mime(data: bytes) -> Optional[str]:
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

_DIRECT_IMAGE_EXT_RE = re.compile(r"\.(?:jpe?g|png|webp)(?:$|\?)", re.IGNORECASE)
_HIGH_RES_HINT_RE = re.compile(
    r"(?:/(?:big|full|orig|original|large|hd|uhd|4k)/|[._-](?:big|full|orig|large)\b)",
    re.IGNORECASE,
)
_THUMB_HINT_RE = re.compile(
    r"(?:/(?:thumb|thumbs|th|small|mini|tn)/|[._-](?:t|thumb|small|mini)\.(?:jpe?g|png|webp)(?:$|\?))",
    re.IGNORECASE,
)
_DECORATIVE_URL_RE = re.compile(
    r"(?:/(?:smiles?|emojis?|avatars?|badges?|icons?)/|favicon|sprite|blank\.gif)",
    re.IGNORECASE,
)
_VIEWER_LOGO_RE = re.compile(r"(?:^|[/_-])logo(?:[._-]|$)", re.IGNORECASE)
_TEXT_HTTP_URL_RE = re.compile(r"https?://[^\s<>\"'()\[\]{}]+", re.IGNORECASE)


def _pick_largest_srcset(raw_srcset: str) -> str:
    """Return the highest-resolution candidate URL from a standard HTML srcset string."""
    best_url = ""
    best_weight = -1.0
    for part in (raw_srcset or "").split(","):
        tokens = part.strip().split()
        if not tokens:
            continue
        cand_url = tokens[0].strip()
        if not cand_url or cand_url.lower().startswith("data:"):
            continue
        weight = 1.0
        if len(tokens) > 1:
            desc = tokens[1].strip().lower()
            try:
                if desc.endswith("w"):
                    weight = float(desc[:-1])
                elif desc.endswith("x"):
                    weight = float(desc[:-1]) * 1000.0
            except ValueError:
                weight = 1.0
        if weight > best_weight:
            best_weight = weight
            best_url = cand_url
    return best_url


def _extract_img_candidates(attr_map: Dict[str, str]) -> List[str]:
    """Return ordered raw image URLs (full-size/lazy attrs and largest srcset before src)."""
    candidates: List[str] = []
    seen: set[str] = set()

    def _push(raw: str) -> None:
        val = (raw or "").strip()
        if (
            not val
            or val.lower().startswith("data:")
            or _DECORATIVE_URL_RE.search(val)
            or val in seen
        ):
            return
        seen.add(val)
        candidates.append(val)

    for key in (
        "data-full",
        "data-original",
        "data-big",
        "data-image",
        "data-hires",
        "data-lazy-src",
        "data-src",
    ):
        _push(attr_map.get(key, ""))
    for srcset_key in ("data-srcset", "srcset"):
        _push(_pick_largest_srcset(attr_map.get(srcset_key, "")))
    _push(attr_map.get("src", ""))
    return candidates


def _resolve_preview_urls(
    raw_candidates: List[str],
    raw_href: Optional[str],
    page_url: str,
) -> Optional[Tuple[str, str]]:
    """Resolve the best allowlisted full-size URL along with the original allowlisted img URL."""
    resolved_img: Optional[str] = None
    for cand in raw_candidates:
        try:
            resolved = urljoin(page_url, cand.strip())
        except ValueError:
            continue
        if not _DECORATIVE_URL_RE.search(resolved) and is_allowed_image_url(resolved):
            resolved_img = resolved
            break
    resolved_href = _is_direct_full_image_link(raw_href or "", page_url)
    if resolved_href and resolved_img:
        chosen = (
            resolved_href
            if _image_quality_rank(resolved_href) <= _image_quality_rank(resolved_img)
            else resolved_img
        )
    else:
        chosen = resolved_href or resolved_img
    if not chosen or not is_allowed_image_url(chosen):
        return None
    return chosen, (resolved_img or chosen)


def _is_direct_full_image_link(href: str, page_url: str) -> Optional[str]:
    """Return resolved href when an enclosing <a> points directly to a full-size allowlisted image."""
    clean = (href or "").strip()
    if not clean or clean.startswith("#") or clean.lower().startswith("javascript:"):
        return None
    try:
        resolved = urljoin(page_url, clean)
    except ValueError:
        return None
    if not is_allowed_image_url(resolved):
        return None
    if _DIRECT_IMAGE_EXT_RE.search(resolved) or _HIGH_RES_HINT_RE.search(resolved):
        return resolved
    return None


def _image_quality_rank(url: str) -> int:
    """Sort key (lower is better): prefer /big/full/orig over standard, and standard over /thumb/small."""
    low = url.lower()
    if _HIGH_RES_HINT_RE.search(low) and not _THUMB_HINT_RE.search(low):
        return 0
    if _THUMB_HINT_RE.search(low):
        return 2
    return 1


class _BBCodePostImgParser(HTMLParser):
    """Extract allowlisted postImg URLs from the first post_body (or document fallback)."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self._post_state = (
            0  # 0=before first post, 1=inside first post, 2=after first post
        )
        self._post_depth = 0
        self._anchor_stack: List[str] = []
        self.first_post_items: List[Tuple[List[str], Optional[str]]] = []
        self.fallback_items: List[Tuple[List[str], Optional[str]]] = []

    def _record(self, candidates: List[str]) -> None:
        if not candidates:
            return
        anchor_href = self._anchor_stack[-1] if self._anchor_stack else None
        if self._post_state == 1:
            self.first_post_items.append((candidates, anchor_href))
        elif self._post_state == 0:
            self.fallback_items.append((candidates, anchor_href))

    def handle_starttag(self, tag: str, attrs: List[Tuple[str, Optional[str]]]) -> None:
        tag_l = tag.lower()
        attr_map = {k.lower(): (v or "") for k, v in attrs}
        classes = {c.lower() for c in attr_map.get("class", "").split()}

        if self._post_state == 0 and (classes & {"post_body", "post-body", "postbody"}):
            self._post_state = 1
            self._post_depth = 1
        elif self._post_state == 1 and tag_l not in _VOID_HTML_TAGS:
            self._post_depth += 1

        if tag_l == "a":
            self._anchor_stack.append(attr_map.get("href", "").strip())

        if tag_l == "var" and "postimg" in classes:
            title_url = attr_map.get("title", "").strip()
            if (
                title_url
                and not title_url.lower().startswith("data:")
                and not _DECORATIVE_URL_RE.search(title_url)
            ):
                self._record([title_url])
        elif tag_l == "img":
            self._record(_extract_img_candidates(attr_map))

    def handle_endtag(self, tag: str) -> None:
        tag_l = tag.lower()
        if tag_l == "a" and self._anchor_stack:
            self._anchor_stack.pop()
        if self._post_state == 1 and tag_l not in _VOID_HTML_TAGS:
            self._post_depth -= 1
            if self._post_depth <= 0:
                self._post_state = 2


def parse_bbcode_preview_images(html: str, page_url: str) -> List[Dict[str, str]]:
    """Parse up to 5 BBCode postImg images (full-res/cover first), keeping only allowlisted hosts."""
    parser = _BBCodePostImgParser()
    parser.feed(html or "")
    parser.close()

    raw_items = (
        parser.first_post_items if parser._post_state > 0 else parser.fallback_items
    )
    big_urls: List[str] = []
    std_urls: List[str] = []
    thumb_urls: List[str] = []
    seen: set[str] = set()

    for raw_candidates, raw_href in raw_items:
        resolved_pair = _resolve_preview_urls(raw_candidates, raw_href, page_url)
        if not resolved_pair:
            continue
        chosen, _ = resolved_pair
        if chosen in seen:
            continue
        seen.add(chosen)
        rank = _image_quality_rank(chosen)
        if rank == 0:
            big_urls.append(chosen)
        elif rank == 2:
            thumb_urls.append(chosen)
        else:
            std_urls.append(chosen)

    ranked_urls = big_urls + std_urls + thumb_urls
    ordered: List[Dict[str, str]] = []
    if ranked_urls:
        ordered.append({"url": ranked_urls[0], "role": "cover"})
        for u in ranked_urls[1:]:
            ordered.append({"url": u, "role": "shot"})

    return ordered[:MAX_PREVIEW_IMAGES]


class _GalleryHTMLParser(HTMLParser):
    """Extract candidate high-resolution image URLs from release gallery HTML pages."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self._anchor_stack: List[str] = []
        self.img_items: List[Tuple[List[str], Optional[str]]] = []

    def handle_starttag(self, tag: str, attrs: List[Tuple[str, Optional[str]]]) -> None:
        tag_l = tag.lower()
        attr_map = {k.lower(): (v or "").strip() for k, v in attrs}
        if tag_l == "a":
            self._anchor_stack.append(attr_map.get("href", ""))
            return
        if tag_l != "img":
            return
        candidates = _extract_img_candidates(attr_map)
        if candidates:
            href = self._anchor_stack[-1] if self._anchor_stack else None
            self.img_items.append((candidates, href))

    def handle_endtag(self, tag: str) -> None:
        if tag.lower() == "a" and self._anchor_stack:
            self._anchor_stack.pop()


def parse_gallery_preview_images(
    html: str,
    page_url: str,
    poster_url: Optional[str] = None,
    *,
    cover_hint: str = "",
    shot_hint: str = "",
) -> List[Dict[str, str]]:
    """Parse up to 5 gallery images (full-res & cover first), falling back to poster_url."""
    parser = _GalleryHTMLParser()
    parser.feed(html or "")
    parser.close()

    covers: List[str] = []
    shots_primary: List[str] = []
    shots_other: List[str] = []
    seen: set[str] = set()
    cover_h = cover_hint.strip().lower()
    shot_h = shot_hint.strip().lower()

    for raw_candidates, raw_href in parser.img_items:
        resolved_pair = _resolve_preview_urls(raw_candidates, raw_href, page_url)
        if not resolved_pair:
            continue
        chosen, orig_img = resolved_pair
        if chosen in seen:
            continue
        seen.add(chosen)
        lowered = chosen.lower()
        orig_lowered = orig_img.lower()
        href_lowered = (raw_href or "").lower()
        if cover_h and (
            cover_h in lowered or cover_h in orig_lowered or cover_h in href_lowered
        ):
            covers.append(chosen)
        elif shot_h and (
            shot_h in lowered or shot_h in orig_lowered or shot_h in href_lowered
        ):
            shots_primary.append(chosen)
        else:
            shots_other.append(chosen)

    covers.sort(key=_image_quality_rank)
    shots_primary.sort(key=_image_quality_rank)
    shots_other.sort(key=_image_quality_rank)

    clean_poster: Optional[str] = None
    if poster_url:
        candidate = poster_url.strip()
        if is_allowed_image_url(candidate):
            clean_poster = candidate

    ordered: List[Dict[str, str]] = []
    used: set[str] = set()
    cover_url = covers[0] if covers else clean_poster
    if cover_url:
        ordered.append({"url": cover_url, "role": "cover"})
        used.add(cover_url)

    for shot in shots_primary + covers[1:] + shots_other:
        if len(ordered) >= MAX_PREVIEW_IMAGES:
            break
        if shot not in used:
            ordered.append({"url": shot, "role": "shot"})
            used.add(shot)

    return ordered[:MAX_PREVIEW_IMAGES]


class _ViewerLinkExtractor(HTMLParser):
    """Collect candidate http(s) viewer-page URLs from <a href> attributes and text nodes."""

    def __init__(self, *, first_post_only: bool = False) -> None:
        super().__init__(convert_charrefs=True)
        self._first_post_only = first_post_only
        self._post_state = 0
        self._post_depth = 0
        self._skip_depth = 0
        self.first_post_raw: List[str] = []
        self.fallback_raw: List[str] = []

    def _record(self, raw_url: str) -> None:
        val = (raw_url or "").strip()
        if not val:
            return
        if self._first_post_only:
            if self._post_state == 1:
                self.first_post_raw.append(val)
            elif self._post_state == 0:
                self.fallback_raw.append(val)
        else:
            self.fallback_raw.append(val)

    def handle_starttag(self, tag: str, attrs: List[Tuple[str, Optional[str]]]) -> None:
        tag_l = tag.lower()
        attr_map = {k.lower(): (v or "") for k, v in attrs}

        if self._first_post_only:
            classes = {c.lower() for c in attr_map.get("class", "").split()}
            if self._post_state == 0 and (
                classes & {"post_body", "post-body", "postbody"}
            ):
                self._post_state = 1
                self._post_depth = 1
            elif self._post_state == 1 and tag_l not in _VOID_HTML_TAGS:
                self._post_depth += 1

        if tag_l in ("script", "style"):
            self._skip_depth += 1
            return

        if tag_l == "a" and self._skip_depth == 0:
            href = attr_map.get("href", "").strip()
            if (
                href
                and not href.startswith("#")
                and not href.lower().startswith("javascript:")
            ):
                self._record(href)

    def handle_endtag(self, tag: str) -> None:
        tag_l = tag.lower()
        if tag_l in ("script", "style") and self._skip_depth > 0:
            self._skip_depth -= 1
        if (
            self._first_post_only
            and self._post_state == 1
            and tag_l not in _VOID_HTML_TAGS
        ):
            self._post_depth -= 1
            if self._post_depth <= 0:
                self._post_state = 2

    def handle_data(self, data: str) -> None:
        if self._skip_depth > 0 or not data or "http" not in data.lower():
            return
        for match in _TEXT_HTTP_URL_RE.finditer(data):
            cleaned = match.group(0).rstrip(".,;:!?)]}\"'")
            if cleaned:
                self._record(cleaned)


def extract_viewer_page_urls(
    html: str,
    page_url: str,
    *,
    first_post_only: bool = False,
) -> List[str]:
    """Extract up to MAX_PREVIEW_IMAGES unique allowlisted viewer-page URLs from tracker HTML."""
    if not _get_viewer_exact_hosts() and not _get_viewer_subdomain_hosts():
        return []
    parser = _ViewerLinkExtractor(first_post_only=first_post_only)
    parser.feed(html or "")
    parser.close()

    raw_urls = (
        parser.first_post_raw
        if (first_post_only and parser._post_state > 0)
        else parser.fallback_raw
    )
    out: List[str] = []
    seen: set[str] = set()
    for raw in raw_urls:
        try:
            resolved = urljoin(page_url, raw)
        except ValueError:
            continue
        if resolved in seen:
            continue
        if not is_allowed_viewer_url(resolved):
            continue
        seen.add(resolved)
        out.append(resolved)
        if len(out) >= MAX_PREVIEW_IMAGES:
            break
    return out


def _parse_html_dim(raw: str) -> int:
    clean = (raw or "").strip().lower().removesuffix("px").strip()
    if not clean:
        return 0
    try:
        val_f = float(clean)
        if not math.isfinite(val_f):
            return 0
        val = int(val_f)
        return val if val > 0 else 0
    except ValueError, OverflowError:
        return 0


def _max_srcset_width(raw_srcset: str) -> int:
    best = 0
    for part in (raw_srcset or "").split(","):
        tokens = part.strip().split()
        if len(tokens) > 1 and tokens[1].strip().lower().endswith("w"):
            try:
                w_f = float(tokens[1].strip()[:-1])
                if not math.isfinite(w_f):
                    continue
                w = int(w_f)
                if w > best:
                    best = w
            except ValueError, OverflowError:
                pass
    return best


class _ViewerPageParser(HTMLParser):
    """Extract og:image metadata and non-decorative <img> candidates from an image viewer page."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self._anchor_stack: List[str] = []
        self.og_image: Optional[str] = None
        self.img_items: List[Tuple[List[str], Optional[str], int, int, int]] = []

    def handle_starttag(self, tag: str, attrs: List[Tuple[str, Optional[str]]]) -> None:
        tag_l = tag.lower()
        attr_map = {k.lower(): (v or "").strip() for k, v in attrs}
        if tag_l == "meta":
            prop = (attr_map.get("property") or attr_map.get("name") or "").lower()
            if prop == "og:image" and self.og_image is None:
                content = attr_map.get("content", "").strip()
                if content:
                    self.og_image = content
            return
        if tag_l == "a":
            self._anchor_stack.append(attr_map.get("href", ""))
            return
        if tag_l != "img":
            return
        candidates = _extract_img_candidates(attr_map)
        if not candidates:
            return
        href = self._anchor_stack[-1] if self._anchor_stack else None
        w = _parse_html_dim(attr_map.get("width", ""))
        h = _parse_html_dim(attr_map.get("height", ""))
        srcset_w = max(
            _max_srcset_width(attr_map.get("data-srcset", "")),
            _max_srcset_width(attr_map.get("srcset", "")),
        )
        self.img_items.append((candidates, href, w, h, srcset_w))

    def handle_endtag(self, tag: str) -> None:
        if tag.lower() == "a" and self._anchor_stack:
            self._anchor_stack.pop()


def parse_viewer_page_image(html: str, page_url: str) -> Optional[str]:
    """Resolve the preview image URL from a viewer page (<meta og:image>, else largest <img>)."""
    parser = _ViewerPageParser()
    parser.feed(html or "")
    parser.close()

    if parser.og_image:
        try:
            og_resolved = urljoin(page_url, parser.og_image)
        except ValueError:
            return None
        if not is_allowed_image_url(og_resolved):
            return None
        if not _DECORATIVE_URL_RE.search(og_resolved) and not _VIEWER_LOGO_RE.search(
            urlparse(og_resolved).path or ""
        ):
            return og_resolved

    best_url: Optional[str] = None
    best_score: Tuple[int, int, int] = (-1, -1, -1)
    for raw_candidates, raw_href, w, h, srcset_w in parser.img_items:
        if (w > 0 and w <= 16) or (h > 0 and h <= 16):
            continue
        resolved_pair = _resolve_preview_urls(raw_candidates, raw_href, page_url)
        if not resolved_pair:
            continue
        chosen, _ = resolved_pair
        if _VIEWER_LOGO_RE.search(urlparse(chosen).path or ""):
            continue
        if w > 0 and h > 0:
            area = w * h
        elif w > 0 or h > 0:
            dim = max(w, h)
            area = dim * dim
        elif srcset_w > 0:
            area = srcset_w * srcset_w
        else:
            area = 0
        if area >= 200 * 200:
            size_tier = 2
        elif area == 0:
            size_tier = 1
        else:
            size_tier = 0
        quality_tier = 2 - _image_quality_rank(chosen)
        score = (size_tier, area, quality_tier)
        if score > best_score:
            best_score = score
            best_url = chosen

    return best_url


def _verify_connected_peer(res: httpx.Response) -> None:
    """Reject internal/private peer IPs at connect time (defends against DNS rebinding)."""
    ext = getattr(res, "extensions", None)
    if not isinstance(ext, dict):
        return
    net_stream = ext.get("network_stream")
    if net_stream is None:
        return
    peername = net_stream.get_extra_info("server_addr") or net_stream.get_extra_info(
        "peername"
    )
    if not isinstance(peername, (tuple, list)) or not peername:
        return
    addr_str = str(peername[0]).split("%", 1)[0]
    try:
        peer_ip = ipaddress.ip_address(addr_str)
    except ValueError as exc:
        raise PreviewBlockedError("Invalid connected peer IP address.") from exc
    if _is_disallowed_ip(peer_ip):
        raise PreviewBlockedError(
            "Preview connection resolved to a disallowed internal IP address."
        )


async def _read_bounded_stream(res: httpx.Response, max_bytes: int) -> bytes:
    cl_raw = (res.headers.get("content-length") or "").strip()
    if cl_raw:
        try:
            if int(cl_raw) > max_bytes:
                raise PreviewTooLargeError("Preview response exceeds size limit.")
        except ValueError:
            pass
    buf = bytearray()
    async for chunk in res.aiter_bytes(65536):
        if len(buf) + len(chunk) > max_bytes:
            raise PreviewTooLargeError("Preview stream exceeded size limit.")
        buf.extend(chunk)
    return bytes(buf)


async def _fetch_bounded_with_url(
    url: str,
    *,
    host_validator: Callable[[str], bool],
    max_bytes: int,
    timeout_seconds: float,
    accept_header: str,
    session_key: str,
) -> Tuple[bytes, str]:
    """Fetch HTTP(S) payload and final URL with strict host allowlist, SSRF re-check per hop, no cookies, no Referer."""
    client = get_preview_client()
    timeout = httpx.Timeout(timeout_seconds, connect=min(4.0, timeout_seconds))
    headers = {
        "User-Agent": _BROWSER_UA,
        "Accept": accept_header,
        "Accept-Language": "en-US,en;q=0.9",
    }
    sem = _get_session_semaphore(session_key)
    current_url = url

    for _ in range(MAX_REDIRECT_HOPS + 1):
        if not host_validator(current_url):
            raise PreviewBlockedError("Preview URL host is not allowlisted.")

        try:
            async with sem:
                ok_ssrf, reason = await validate_download_url(
                    current_url, allow_prowlarr=False
                )
                if not ok_ssrf:
                    raise PreviewBlockedError(
                        reason or "Preview URL failed SSRF validation."
                    )
                async with asyncio.timeout(timeout_seconds + 2.0):
                    async with client.stream(
                        "GET",
                        current_url,
                        headers=headers,
                        follow_redirects=False,
                        timeout=timeout,
                    ) as res:
                        _verify_connected_peer(res)
                        status_code = res.status_code
                        res_headers = res.headers
                        body = (
                            await _read_bounded_stream(res, max_bytes)
                            if status_code == 200
                            else b""
                        )
        except PreviewError:
            raise
        except TimeoutError as exc:
            raise PreviewUpstreamError("Preview upstream timed out.") from exc
        except (httpx.HTTPError, OSError) as exc:
            if "disallowed" in str(exc).lower() or "peer address" in str(exc).lower():
                raise PreviewBlockedError(
                    "Preview connection resolved to a disallowed internal IP address."
                ) from exc
            raise PreviewUpstreamError(
                f"Preview upstream failed ({type(exc).__name__})."
            ) from exc

        if status_code in (301, 302, 303, 307, 308):
            location = (res_headers.get("location") or "").strip()
            if not location or has_control_chars(location):
                raise PreviewBlockedError("Invalid redirect target.")
            current_url = urljoin(current_url, location)
            continue

        if status_code != 200:
            raise PreviewUpstreamError(f"Preview upstream returned HTTP {status_code}.")
        return body, current_url

    raise PreviewUpstreamError("Too many preview redirects.")


async def _fetch_bounded(
    url: str,
    *,
    host_validator: Callable[[str], bool],
    max_bytes: int,
    timeout_seconds: float,
    accept_header: str,
    session_key: str,
) -> bytes:
    """Fetch HTTP(S) payload with strict host allowlist, SSRF re-check per hop, no cookies, no Referer."""
    body, _ = await _fetch_bounded_with_url(
        url,
        host_validator=host_validator,
        max_bytes=max_bytes,
        timeout_seconds=timeout_seconds,
        accept_header=accept_header,
        session_key=session_key,
    )
    return body


def _get_cached_viewer_image(viewer_url: str) -> Optional[str]:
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


async def _resolve_viewer_page_url(viewer_url: str, session_key: str) -> Optional[str]:
    """Fetch an allowlisted image-host viewer page and resolve it to an allowlisted image URL."""
    if not is_allowed_viewer_url(viewer_url):
        return None
    cached = _get_cached_viewer_image(viewer_url)
    if cached is not None:
        return cached if is_allowed_image_url(cached) else None

    try:
        viewer_bytes, final_url = await _fetch_bounded_with_url(
            viewer_url,
            host_validator=is_allowed_viewer_url,
            max_bytes=MAX_PREVIEW_PAGE_BYTES,
            timeout_seconds=PAGE_TIMEOUT_SECONDS,
            accept_header="text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            session_key=session_key,
        )
    except PreviewError:
        return None

    viewer_html = viewer_bytes.decode("utf-8", errors="replace")
    resolved_img = parse_viewer_page_image(viewer_html, final_url)
    if not resolved_img or not is_allowed_image_url(resolved_img):
        return None
    _set_cached_viewer_image(viewer_url, resolved_img)
    return resolved_img


def _get_cached_list(cache_key: Tuple[str, str]) -> Optional[List[Dict[str, str]]]:
    entry = _list_cache.get(cache_key)
    if entry is None:
        return None
    expires_at, images = entry
    if expires_at <= time.monotonic():
        _list_cache.pop(cache_key, None)
        return None
    _list_cache.move_to_end(cache_key)
    return [dict(img) for img in images]


def _set_cached_list(cache_key: Tuple[str, str], images: List[Dict[str, str]]) -> None:
    _list_cache[cache_key] = (
        time.monotonic() + PREVIEW_CACHE_TTL_SECONDS,
        [dict(img) for img in images],
    )
    _list_cache.move_to_end(cache_key)
    while len(_list_cache) > MAX_LIST_CACHE_ENTRIES:
        _list_cache.popitem(last=False)


def _get_cached_image(img_url: str) -> Optional[Tuple[bytes, str]]:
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


async def resolve_preview_images(
    *,
    indexer: str,
    info_url: Optional[str],
    poster_url: Optional[str] = None,
    session_key: str = "",
) -> List[Dict[str, str]]:
    """Resolve up to 5 cover/screenshot URLs for an adult tracker release."""
    t0 = time.perf_counter()

    canon_indexer = canonical_preview_indexer(indexer)
    if canon_indexer is None:
        raise PreviewNotFoundError("Preview indexer not supported.")

    src_cfg = _get_preview_sources().get(canon_indexer, {})
    allow_poster_fallback = bool(src_cfg.get("poster_fallback", False))

    clean_info = (info_url or "").strip()
    clean_poster = (poster_url or "").strip() or None
    if clean_poster and not is_allowed_image_url(clean_poster):
        clean_poster = None

    if not clean_info:
        if allow_poster_fallback and clean_poster:
            elapsed_ms = (time.perf_counter() - t0) * 1000.0
            logger.info(
                "Adult preview resolved indexer=%s images=1 cached=false elapsed_ms=%.1f",
                canon_indexer,
                elapsed_ms,
            )
            return [{"url": clean_poster, "role": "cover"}]
        raise PreviewNotFoundError("Preview target unavailable.")

    if not is_allowed_page_url(clean_info, canon_indexer):
        raise PreviewNotFoundError("Preview host is not allowlisted.")

    cache_key = (canon_indexer, clean_info)
    cached_list = _get_cached_list(cache_key)
    if cached_list is not None:
        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        logger.info(
            "Adult preview resolved indexer=%s images=%d cached=true elapsed_ms=%.1f",
            canon_indexer,
            len(cached_list),
            elapsed_ms,
        )
        return cached_list

    _enforce_preview_rate_limit(session_key)

    try:
        page_bytes = await _fetch_bounded(
            clean_info,
            host_validator=lambda u: is_allowed_page_url(u, canon_indexer),
            max_bytes=MAX_PREVIEW_PAGE_BYTES,
            timeout_seconds=PAGE_TIMEOUT_SECONDS,
            accept_header="text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            session_key=session_key,
        )
    except PreviewUpstreamError:
        if allow_poster_fallback and clean_poster:
            elapsed_ms = (time.perf_counter() - t0) * 1000.0
            logger.info(
                "Adult preview fallback indexer=%s images=1 cached=false elapsed_ms=%.1f",
                canon_indexer,
                elapsed_ms,
            )
            return [{"url": clean_poster, "role": "cover"}]
        raise

    html_text = page_bytes.decode("utf-8", errors="replace")
    is_bbcode = src_cfg.get("parser") == "bbcode"
    if is_bbcode:
        images = parse_bbcode_preview_images(html_text, clean_info)
    else:
        images = parse_gallery_preview_images(
            html_text,
            clean_info,
            poster_url=clean_poster,
            cover_hint=str(src_cfg.get("cover_hint") or ""),
            shot_hint=str(src_cfg.get("shot_hint") or ""),
        )

    if len(images) < MAX_PREVIEW_IMAGES:
        viewer_urls = extract_viewer_page_urls(
            html_text,
            clean_info,
            first_post_only=is_bbcode,
        )
        if viewer_urls:
            resolved_viewer_imgs = await asyncio.gather(
                *(_resolve_viewer_page_url(v_url, session_key) for v_url in viewer_urls)
            )
            seen_urls = {item["url"] for item in images}
            for img_url in resolved_viewer_imgs:
                if len(images) >= MAX_PREVIEW_IMAGES:
                    break
                if not img_url or img_url in seen_urls:
                    continue
                seen_urls.add(img_url)
                role = "cover" if not images else "shot"
                images.append({"url": img_url, "role": role})

    _set_cached_list(cache_key, images)
    elapsed_ms = (time.perf_counter() - t0) * 1000.0
    logger.info(
        "Adult preview resolved indexer=%s images=%d cached=false elapsed_ms=%.1f",
        canon_indexer,
        len(images),
        elapsed_ms,
    )
    return images


async def fetch_preview_image(
    *,
    indexer: str,
    img_url: str,
    session_key: str = "",
) -> Tuple[bytes, str]:
    """Fetch, size-check, and magic-sniff an allowlisted preview image."""
    t0 = time.perf_counter()
    clean_url = (img_url or "").strip()
    if not clean_url or not is_allowed_image_url(clean_url):
        raise PreviewNotFoundError("Preview image host is not allowlisted.")

    cached = _get_cached_image(clean_url)
    if cached is not None:
        data, mime = cached
        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        logger.info(
            "Adult preview image served indexer=%s mime=%s bytes=%d cached=true elapsed_ms=%.1f",
            indexer or "Unknown",
            mime,
            len(data),
            elapsed_ms,
        )
        return data, mime

    data = await _fetch_bounded(
        clean_url,
        host_validator=is_allowed_image_url,
        max_bytes=MAX_PREVIEW_IMAGE_BYTES,
        timeout_seconds=IMAGE_TIMEOUT_SECONDS,
        accept_header="image/webp,image/png,image/jpeg,*/*;q=0.8",
        session_key=session_key,
    )

    if len(data) < MIN_PREVIEW_IMAGE_BYTES:
        raise PreviewInvalidImageError("Preview image too small.")

    mime = sniff_image_mime(data)
    if mime is None:
        raise PreviewUnsupportedMediaError("Unsupported preview image format.")

    _set_cached_image(clean_url, data, mime)
    elapsed_ms = (time.perf_counter() - t0) * 1000.0
    logger.info(
        "Adult preview image served indexer=%s mime=%s bytes=%d cached=false elapsed_ms=%.1f",
        indexer or "Unknown",
        mime,
        len(data),
        elapsed_ms,
    )
    return data, mime
