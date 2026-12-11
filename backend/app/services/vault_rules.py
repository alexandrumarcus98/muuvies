"""One rule for "is this qBittorrent torrent adult?", shared by every vault-gated path.

The queue, telemetry, watchdog, playback progress and streaming paths each used
to carry their own copy of this check, and they drifted: streaming only knew
the exact category `adult` and anything containing `xxx`, so a torrent filed
under `adult-manual` streamed without a vault check. Keep it conservative:
hiding a normal torrent while the vault is locked is acceptable, showing an
adult one is not.
"""

from __future__ import annotations

import re
from collections.abc import Mapping
from typing import Any

from backend.app.services.search_scoring import get_adult_indexer_keywords, matches_adult_marker

# "xxx" as its own token. `\b` treats "_" as a word character, so names like
# "Studio_XXX_2160p" need an explicit alphanumeric guard instead.
_XXX_TOKEN_RE = re.compile(r"(?<![a-z0-9])xxx(?![a-z0-9])", re.IGNORECASE)
_ADULT_CATEGORY_WORDS = ("xxx", "porn", "whisparr")


def is_adult_category(category: str | None) -> bool:
    """`adult`, `adult-manual`, `Adult/4K`, `xxx`, `porn`, `whisparr`, ... (case-insensitive)."""
    cat = (category or "").strip().lower()
    if not cat:
        return False
    if cat.startswith("adult"):
        return True
    return any(word in cat for word in _ADULT_CATEGORY_WORDS)


def is_adult_release_name(name: str | None) -> bool:
    """A standalone `XXX` token, or a configured adult keyword (ADULT_INDEXER_KEYWORDS), in the name."""
    text = name or ""
    if not text:
        return False
    if _XXX_TOKEN_RE.search(text):
        return True
    lowered = text.lower()
    return any(kw in lowered for kw in get_adult_indexer_keywords())


def is_adult_torrent(torrent: Mapping[str, Any]) -> bool:
    """Category, tags, release name or tracker marks a qBittorrent torrent as adult."""
    if is_adult_category(str(torrent.get("category") or "")):
        return True
    tags = str(torrent.get("tags") or "")
    if any(is_adult_category(tag) for tag in tags.split(",")):
        return True
    if is_adult_release_name(str(torrent.get("name") or "")):
        return True
    tracker = str(torrent.get("tracker") or "")
    return bool(tracker) and matches_adult_marker(tracker)
