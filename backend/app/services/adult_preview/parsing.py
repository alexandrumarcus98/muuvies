"""Shared HTML attribute, srcset, and image-quality parsing helpers for Adult Vault previews."""

from __future__ import annotations

import re
from urllib.parse import urljoin

from backend.app.services.adult_preview.allowlist import (
    is_allowed_image_url,
)

_VOID_HTML_TAGS = frozenset(
    {"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"}
)
_VOID_HTML_TAGS = frozenset(
    {"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"}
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


def _extract_img_candidates(attr_map: dict[str, str]) -> list[str]:
    """Return ordered raw image URLs (full-size/lazy attrs and largest srcset before src)."""
    candidates: list[str] = []
    seen: set[str] = set()

    def _push(raw: str) -> None:
        val = (raw or "").strip()
        if not val or val.lower().startswith("data:") or _DECORATIVE_URL_RE.search(val) or val in seen:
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
    raw_candidates: list[str],
    raw_href: str | None,
    page_url: str,
) -> tuple[str, str] | None:
    """Resolve the best allowlisted full-size URL along with the original allowlisted img URL."""
    resolved_img: str | None = None
    for cand in raw_candidates:
        try:
            resolved = urljoin(page_url, cand.strip())
        except ValueError:
            continue
        if not _DECORATIVE_URL_RE.search(resolved) and is_allowed_image_url(resolved):
            resolved_img = resolved
            break
    resolved_href = _is_direct_full_image_link(raw_href or "", page_url)
    chosen: str | None
    if resolved_href and resolved_img:
        chosen = (
            resolved_href if _image_quality_rank(resolved_href) <= _image_quality_rank(resolved_img) else resolved_img
        )
    else:
        chosen = resolved_href or resolved_img
    if not chosen or not is_allowed_image_url(chosen):
        return None
    return chosen, (resolved_img or chosen)


def _is_direct_full_image_link(href: str, page_url: str) -> str | None:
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
