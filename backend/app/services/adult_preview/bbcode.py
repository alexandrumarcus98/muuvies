"""BBCode / forum thread preview parser (e.g., PornoLab, XXXClub)."""

from __future__ import annotations

from html.parser import HTMLParser

from backend.app.services.adult_preview.allowlist import MAX_PREVIEW_IMAGES
from backend.app.services.adult_preview.parsing import (
    _DECORATIVE_URL_RE,
    _VOID_HTML_TAGS,
    _extract_img_candidates,
    _image_quality_rank,
    _resolve_preview_urls,
)


class _BBCodePostImgParser(HTMLParser):
    """Extract allowlisted postImg URLs from the first post_body (or document fallback)."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self._post_state = 0  # 0=before first post, 1=inside first post, 2=after first post
        self._post_depth = 0
        self._anchor_stack: list[str] = []
        self.first_post_items: list[tuple[list[str], str | None]] = []
        self.fallback_items: list[tuple[list[str], str | None]] = []

    def _record(self, candidates: list[str]) -> None:
        if not candidates:
            return
        anchor_href = self._anchor_stack[-1] if self._anchor_stack else None
        if self._post_state == 1:
            self.first_post_items.append((candidates, anchor_href))
        elif self._post_state == 0:
            self.fallback_items.append((candidates, anchor_href))

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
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
            if title_url and not title_url.lower().startswith("data:") and not _DECORATIVE_URL_RE.search(title_url):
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


def parse_bbcode_preview_images(html: str, page_url: str) -> list[dict[str, str]]:
    """Parse up to 5 BBCode postImg images (full-res/cover first), keeping only allowlisted hosts."""
    parser = _BBCodePostImgParser()
    parser.feed(html or "")
    parser.close()

    raw_items = parser.first_post_items if parser._post_state > 0 else parser.fallback_items
    big_urls: list[str] = []
    std_urls: list[str] = []
    thumb_urls: list[str] = []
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
    ordered: list[dict[str, str]] = []
    if ranked_urls:
        ordered.append({"url": ranked_urls[0], "role": "cover"})
        for u in ranked_urls[1:]:
            ordered.append({"url": u, "role": "shot"})

    return ordered[:MAX_PREVIEW_IMAGES]
