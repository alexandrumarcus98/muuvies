"""SSRF-hardened HTTP fetcher and orchestration for Adult Vault previews."""

from __future__ import annotations

import asyncio
import ipaddress
import re
import time
from collections.abc import Callable
from urllib.parse import urljoin

import httpx

from backend.app.services.adult_preview.allowlist import (
    _BROWSER_UA,
    IMAGE_TIMEOUT_SECONDS,
    MAX_PREVIEW_IMAGE_BYTES,
    MAX_PREVIEW_IMAGES,
    MAX_PREVIEW_PAGE_BYTES,
    MAX_REDIRECT_HOPS,
    MIN_PREVIEW_IMAGE_BYTES,
    PAGE_TIMEOUT_SECONDS,
    PreviewBlockedError,
    PreviewError,
    PreviewInvalidImageError,
    PreviewNotFoundError,
    PreviewTooLargeError,
    PreviewUnsupportedMediaError,
    PreviewUpstreamError,
    _enforce_preview_rate_limit,
    _get_cached_image,
    _get_cached_list,
    _get_cached_viewer_image,
    _get_preview_sources,
    _get_session_semaphore,
    _set_cached_image,
    _set_cached_list,
    _set_cached_viewer_image,
    canonical_preview_indexer,
    is_allowed_image_url,
    is_allowed_page_url,
    is_allowed_viewer_url,
    logger,
    resolve_effective_preview_indexer,
    sniff_image_mime,
)
from backend.app.services.adult_preview.bbcode import parse_bbcode_preview_images
from backend.app.services.adult_preview.gallery import parse_gallery_preview_images
from backend.app.services.adult_preview.viewer import extract_viewer_page_urls, parse_viewer_page_image
from backend.app.services.url_safety import _is_disallowed_ip, has_control_chars


def _verify_connected_peer(res: httpx.Response) -> None:
    """Reject internal/private peer IPs at connect time (defends against DNS rebinding)."""
    ext = getattr(res, "extensions", None)
    if not isinstance(ext, dict):
        return
    net_stream = ext.get("network_stream")
    if net_stream is None:
        return
    peername = net_stream.get_extra_info("server_addr") or net_stream.get_extra_info("peername")
    if not isinstance(peername, (tuple, list)) or not peername:
        return
    addr_str = str(peername[0]).split("%", 1)[0]
    try:
        peer_ip = ipaddress.ip_address(addr_str)
    except ValueError as exc:
        raise PreviewBlockedError("Invalid connected peer IP address.") from exc
    if _is_disallowed_ip(peer_ip):
        raise PreviewBlockedError("Preview connection resolved to a disallowed internal IP address.")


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
) -> tuple[bytes, str]:
    """Fetch HTTP(S) payload and final URL with strict host allowlist, SSRF re-check per hop, no cookies, no Referer."""
    from backend.app.services import adult_preview as _pkg

    client = _pkg.get_preview_client()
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
                ok_ssrf, reason = await _pkg.validate_download_url(current_url, allow_prowlarr=False)
                if not ok_ssrf:
                    raise PreviewBlockedError(reason or "Preview URL failed SSRF validation.")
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
                        body = await _read_bounded_stream(res, max_bytes) if status_code == 200 else b""
        except PreviewError:
            raise
        except TimeoutError as exc:
            raise PreviewUpstreamError("Preview upstream timed out.") from exc
        except (httpx.HTTPError, OSError) as exc:
            if "disallowed" in str(exc).lower() or "peer address" in str(exc).lower():
                raise PreviewBlockedError("Preview connection resolved to a disallowed internal IP address.") from exc
            raise PreviewUpstreamError(f"Preview upstream failed ({type(exc).__name__}).") from exc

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


async def _resolve_viewer_page_url(viewer_url: str, session_key: str) -> str | None:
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


async def resolve_preview_images(
    *,
    indexer: str,
    info_url: str | None,
    poster_url: str | None = None,
    session_key: str = "",
) -> list[dict[str, str]]:
    """Resolve up to 5 cover/screenshot URLs for an adult tracker release."""
    t0 = time.perf_counter()

    canon_indexer = canonical_preview_indexer(indexer)
    effective_indexer = resolve_effective_preview_indexer(indexer)
    if effective_indexer is None:
        raise PreviewNotFoundError("Preview indexer not supported.")

    src_cfg = _get_preview_sources().get(canon_indexer, {}) if canon_indexer is not None else {}
    allow_poster_fallback = True if canon_indexer is None else bool(src_cfg.get("poster_fallback", False))

    clean_info = (info_url or "").strip()
    clean_poster = (poster_url or "").strip() or None
    if clean_poster and not is_allowed_image_url(clean_poster):
        clean_poster = None

    if not clean_info:
        if allow_poster_fallback and clean_poster:
            elapsed_ms = (time.perf_counter() - t0) * 1000.0
            logger.info(
                "Adult preview resolved indexer=%s images=1 cached=false elapsed_ms=%.1f",
                effective_indexer,
                elapsed_ms,
            )
            return [{"url": clean_poster, "role": "cover"}]
        raise PreviewNotFoundError("Preview target unavailable.")

    if not is_allowed_page_url(clean_info, effective_indexer):
        raise PreviewNotFoundError("Preview host is not allowlisted.")

    cache_key = (effective_indexer, clean_info)
    cached_list = _get_cached_list(cache_key)
    if cached_list is not None:
        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        logger.info(
            "Adult preview resolved indexer=%s images=%d cached=true elapsed_ms=%.1f",
            effective_indexer,
            len(cached_list),
            elapsed_ms,
        )
        return cached_list

    _enforce_preview_rate_limit(session_key)

    try:
        page_bytes = await _fetch_bounded(
            clean_info,
            host_validator=lambda u: is_allowed_page_url(u, effective_indexer),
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
                effective_indexer,
                elapsed_ms,
            )
            return [{"url": clean_poster, "role": "cover"}]
        raise

    html_text = page_bytes.decode("utf-8", errors="replace")
    if canon_indexer is not None:
        is_bbcode = src_cfg.get("parser") == "bbcode"
    else:
        is_bbcode = bool(re.search(r"post[-_]?body|postimg", html_text, re.IGNORECASE))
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

    if not images and allow_poster_fallback and clean_poster:
        images = [{"url": clean_poster, "role": "cover"}]

    _set_cached_list(cache_key, images)
    elapsed_ms = (time.perf_counter() - t0) * 1000.0
    logger.info(
        "Adult preview resolved indexer=%s images=%d cached=false elapsed_ms=%.1f",
        effective_indexer,
        len(images),
        elapsed_ms,
    )
    return images


async def fetch_preview_image(
    *,
    indexer: str,
    img_url: str,
    session_key: str = "",
) -> tuple[bytes, str]:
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

    sniffed_mime = sniff_image_mime(data)
    if sniffed_mime is None:
        raise PreviewUnsupportedMediaError("Unsupported preview image format.")

    _set_cached_image(clean_url, data, sniffed_mime)
    elapsed_ms = (time.perf_counter() - t0) * 1000.0
    logger.info(
        "Adult preview image served indexer=%s mime=%s bytes=%d cached=false elapsed_ms=%.1f",
        indexer or "Unknown",
        sniffed_mime,
        len(data),
        elapsed_ms,
    )
    return data, sniffed_mime
