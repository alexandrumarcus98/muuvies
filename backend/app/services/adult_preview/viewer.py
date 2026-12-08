"""Image-viewer link extractor and viewer-page image parser."""

from __future__ import annotations

import math
from html.parser import HTMLParser
from urllib.parse import urljoin, urlparse

from backend.app.config import settings
from backend.app.services.adult_preview.allowlist import (
    MAX_PREVIEW_IMAGES,
    _get_viewer_exact_hosts,
    _get_viewer_subdomain_hosts,
    _is_host_in_allowlist,
    is_allowed_image_url,
    is_allowed_viewer_url,
)
from backend.app.services.adult_preview.parsing import (
    _DECORATIVE_URL_RE,
    _TEXT_HTTP_URL_RE,
    _VIEWER_LOGO_RE,
    _VOID_HTML_TAGS,
    _extract_img_candidates,
    _image_quality_rank,
    _resolve_preview_urls,
)


class _ViewerLinkExtractor(HTMLParser):
    """Collect candidate http(s) viewer-page URLs from <a href> attributes and text nodes."""

    def __init__(self, *, first_post_only: bool = False) -> None:
        super().__init__(convert_charrefs=True)
        self._first_post_only = first_post_only
        self._post_state = 0
        self._post_depth = 0
        self._skip_depth = 0
        self.first_post_raw: list[str] = []
        self.fallback_raw: list[str] = []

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

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        tag_l = tag.lower()
        attr_map = {k.lower(): (v or "") for k, v in attrs}

        if self._first_post_only:
            classes = {c.lower() for c in attr_map.get("class", "").split()}
            if self._post_state == 0 and (classes & {"post_body", "post-body", "postbody"}):
                self._post_state = 1
                self._post_depth = 1
            elif self._post_state == 1 and tag_l not in _VOID_HTML_TAGS:
                self._post_depth += 1

        if tag_l in ("script", "style"):
            self._skip_depth += 1
            return

        if tag_l == "a" and self._skip_depth == 0:
            href = attr_map.get("href", "").strip()
            if href and not href.startswith("#") and not href.lower().startswith("javascript:"):
                self._record(href)

    def handle_endtag(self, tag: str) -> None:
        tag_l = tag.lower()
        if tag_l in ("script", "style") and self._skip_depth > 0:
            self._skip_depth -= 1
        if self._first_post_only and self._post_state == 1 and tag_l not in _VOID_HTML_TAGS:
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
) -> list[str]:
    """Extract up to MAX_PREVIEW_IMAGES unique allowlisted viewer-page URLs from tracker HTML."""
    if (
        not settings.ADULT_PREVIEW_AUTO_PUBLIC_IMAGES
        and not _get_viewer_exact_hosts()
        and not _get_viewer_subdomain_hosts()
    ):
        return []
    parser = _ViewerLinkExtractor(first_post_only=first_post_only)
    parser.feed(html or "")
    parser.close()

    page_host = (urlparse(page_url).hostname or "").rstrip(".").lower()
    raw_urls = parser.first_post_raw if (first_post_only and parser._post_state > 0) else parser.fallback_raw
    out: list[str] = []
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
        # When auto-public-images is enabled without explicit viewer host allowlists,
        # skip same-origin tracker navigation links so they cannot crowd out external viewers.
        resolved_host = (urlparse(resolved).hostname or "").rstrip(".").lower()
        if (
            page_host
            and resolved_host == page_host
            and not _is_host_in_allowlist(resolved, _get_viewer_exact_hosts(), _get_viewer_subdomain_hosts())
        ):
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
        self._anchor_stack: list[str] = []
        self.og_image: str | None = None
        self.img_items: list[tuple[list[str], str | None, int, int, int]] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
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


def parse_viewer_page_image(html: str, page_url: str) -> str | None:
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
        if not _DECORATIVE_URL_RE.search(og_resolved) and not _VIEWER_LOGO_RE.search(urlparse(og_resolved).path or ""):
            return og_resolved

    best_url: str | None = None
    best_score: tuple[int, int, int] = (-1, -1, -1)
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
