"""Gallery-style torrent detail preview parser."""

from __future__ import annotations

from html.parser import HTMLParser

from backend.app.services.adult_preview.allowlist import MAX_PREVIEW_IMAGES, is_allowed_image_url
from backend.app.services.adult_preview.parsing import (
    _extract_img_candidates,
    _image_quality_rank,
    _resolve_preview_urls,
)


class _GalleryHTMLParser(HTMLParser):
    """Extract candidate high-resolution image URLs from release gallery HTML pages."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self._anchor_stack: list[str] = []
        self.img_items: list[tuple[list[str], str | None]] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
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
    poster_url: str | None = None,
    *,
    cover_hint: str = "",
    shot_hint: str = "",
) -> list[dict[str, str]]:
    """Parse up to 5 gallery images (full-res & cover first), falling back to poster_url."""
    parser = _GalleryHTMLParser()
    parser.feed(html or "")
    parser.close()

    covers: list[str] = []
    shots_primary: list[str] = []
    shots_other: list[str] = []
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
        if cover_h and (cover_h in lowered or cover_h in orig_lowered or cover_h in href_lowered):
            covers.append(chosen)
        elif shot_h and (shot_h in lowered or shot_h in orig_lowered or shot_h in href_lowered):
            shots_primary.append(chosen)
        else:
            shots_other.append(chosen)

    covers.sort(key=_image_quality_rank)
    shots_primary.sort(key=_image_quality_rank)
    shots_other.sort(key=_image_quality_rank)

    clean_poster: str | None = None
    if poster_url:
        candidate = poster_url.strip()
        if is_allowed_image_url(candidate):
            clean_poster = candidate

    ordered: list[dict[str, str]] = []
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
