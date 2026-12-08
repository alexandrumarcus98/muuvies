"""Prompt templates, release attribute helpers, and payload compression for AI Curator."""

from __future__ import annotations

import hashlib
import json
import re
from typing import Any

from backend.app.schemas import QualityBadge, SmartRankingSummary
from backend.app.services.search_scoring import matches_adult_marker, scrub_adult_tokens

REPUTABLE_GROUPS = {
    "framestor",
    "playbd",
    "flux",
    "ntb",
    "cmrg",
    "don",
    "ctrlhd",
    "kogi",
    "tigole",
    "qxr",
    "epsilon",
    "d-z0n",
    "kings",
    "monkee",
    "decibeel",
    "bhd",
    "hdb",
    "chd",
    "wiki",
    "tayto",
    "hifi",
}


def parse_release_attributes(title: str) -> dict[str, Any]:
    """Extract resolution, source, HDR, audio codec, and release group from a torrent title."""
    t_lower = title.lower()
    # Treat underscores as word separators so Movie_720p_WEB-DL.MP4 matches boundaries, while keeping "shadow" excluded.
    t_norm = t_lower.replace("_", " ")
    badges: list[QualityBadge] = []
    tags: list[str] = []

    # Resolution (word-boundary safe so substrings like "shadow" never match "hd")
    res = None
    if re.search(r"\b(?:2160p|4k|uhd)\b", t_norm):
        res = "4K 2160p"
        badges.append(QualityBadge(label="4K UHD", color="purple"))
        tags.append("4K UHD")
    elif re.search(r"\b(?:1080p|fhd)\b", t_norm):
        res = "1080p"
        badges.append(QualityBadge(label="1080p", color="blue"))
        tags.append("1080p")
    elif re.search(r"\b720p\b", t_norm):
        res = "720p"
        badges.append(QualityBadge(label="720p", color="gray"))
        tags.append("720p")
    elif re.search(r"\b(?:480p|360p|sd|dvdrip|web-?sd)\b", t_norm):
        res = "480p"
        badges.append(QualityBadge(label="480p", color="gray"))
        tags.append("480p")

    if re.search(r"\b(?:vr|vr180|180x180|360x180|sbs|oculus|gearvr)\b", t_norm):
        if res is None:
            res = "VR"
        badges.append(QualityBadge(label="VR", color="purple"))
        tags.append("VR")

    if re.search(r"\b60\s?fps\b", t_norm):
        badges.append(QualityBadge(label="60fps", color="blue"))
        tags.append("60fps")

    # Source
    source = "Unknown"
    if "remux" in t_lower:
        source = "REMUX"
        badges.append(QualityBadge(label="REMUX", color="green"))
        tags.append("REMUX")
    elif "bluray" in t_lower or "blu-ray" in t_lower or "bdrip" in t_lower:
        source = "BluRay"
        badges.append(QualityBadge(label="BluRay", color="blue"))
        tags.append("BluRay")
    elif "web-dl" in t_lower or "webdl" in t_lower:
        source = "WEB-DL"
        badges.append(QualityBadge(label="WEB-DL", color="cyan"))
        tags.append("WEB-DL")
    elif "webrip" in t_lower:
        source = "WEBRip"
        badges.append(QualityBadge(label="WEBRip", color="yellow"))
        tags.append("WEBRip")
    elif "cam" in t_norm or "telesync" in t_norm or re.search(r"\bts\b", t_norm):
        source = "CAM/TS"
        badges.append(QualityBadge(label="CAM / Low Quality", color="red"))
        tags.append("CAM/TS")

    # Codec & Container hints
    if re.search(r"\b(?:hevc|x265|h\.?265)\b", t_norm):
        badges.append(QualityBadge(label="HEVC", color="blue"))
        tags.append("HEVC")
    if re.search(r"(?:\.mp4\b|\bmp4\b)", t_norm):
        badges.append(QualityBadge(label="MP4", color="gray"))
        tags.append("MP4")

    # HDR / Color
    has_dv = "dv" in t_lower or "dovi" in t_lower or "dolby vision" in t_lower
    has_hdr = "hdr" in t_lower
    if has_dv:
        badges.append(QualityBadge(label="Dolby Vision", color="purple"))
        tags.append("DV")
    if "hdr10+" in t_lower:
        badges.append(QualityBadge(label="HDR10+", color="yellow"))
        tags.append("HDR10+")
    elif has_hdr:
        badges.append(QualityBadge(label="HDR", color="yellow"))
        tags.append("HDR")

    # Audio
    has_premium_audio = False
    if "atmos" in t_lower:
        badges.append(QualityBadge(label="Atmos", color="indigo"))
        tags.append("Atmos")
        has_premium_audio = True
    elif "truehd" in t_lower:
        badges.append(QualityBadge(label="TrueHD", color="indigo"))
        tags.append("TrueHD")
        has_premium_audio = True
    elif "dts-hd" in t_lower:
        badges.append(QualityBadge(label="DTS-HD", color="indigo"))
        tags.append("DTS-HD")
        has_premium_audio = True

    # Group detection
    group_match = re.search(r"-([A-Za-z0-9_]+)(?:\[.*?\])?$", title.strip())
    detected_group = group_match.group(1).lower() if group_match else None
    if detected_group and detected_group in REPUTABLE_GROUPS:
        p2p_tag = f"P2P:{detected_group.upper()}"
        badges.append(QualityBadge(label=f"P2P: {detected_group.upper()}", color="green"))
        tags.append(p2p_tag)

    return {
        "resolution": res,
        "source": source,
        "badges": badges,
        "tags": tags,
        "group": detected_group,
        "has_dv": has_dv,
        "has_hdr": has_hdr,
        "has_premium_audio": has_premium_audio,
    }


def find_library_match(title: str, library_items: list[dict[str, Any]]) -> tuple[bool, str | None, str | None]:
    """Return (in_library, status_note, canonical_stream_id) for an *arr library match."""
    clean_title = re.sub(r"[^a-zA-Z0-9 ]", "", title.lower())
    for item in library_items:
        lib_title = item.get("title", "")
        clean_lib = re.sub(r"[^a-zA-Z0-9 ]", "", lib_title.lower())
        if clean_lib and (clean_lib in clean_title or clean_title in clean_lib):
            status_note = f"Already in library: '{lib_title}'"
            if item.get("has_file"):
                status_note += " (File on disk)"
            svc, ext_id = item.get("service"), item.get("id")
            stream_id = (
                f"{svc}:{ext_id}" if (svc and ext_id is not None) else (str(ext_id) if ext_id is not None else None)
            )
            return True, status_note, stream_id
    return False, None, None


def check_library_duplicate(title: str, library_items: list[dict[str, Any]]) -> tuple[bool, str | None]:
    """Check if a candidate release matches an item in the user's *arr library mirror."""
    matched, note, _ = find_library_match(title, library_items)
    return matched, note


def is_adult_item(item: dict[str, Any]) -> bool:
    """Return True if a release, library entry, or torrent belongs to the Adult Vault."""
    if not isinstance(item, dict):
        return False
    if item.get("is_adult"):
        return True
    if str(item.get("service") or "").strip().lower() == "whisparr":
        return True
    cat_id = item.get("category_id")
    if isinstance(cat_id, int) and 6000 <= cat_id < 7000:
        return True
    for field in ("category", "indexer", "tracker"):
        val = str(item.get(field) or "")
        if val and matches_adult_marker(val):
            return True
    return any(matches_adult_marker(str(src or "")) for src in item.get("sources") or [])


def _scrub_adult_text(value: str) -> str:
    return scrub_adult_tokens(value or "")


SYSTEM_PROMPT = (
    "You are an expert seedbox release curator and media preservation specialist. "
    "Evaluate the compressed top 8 candidate releases based on bitrate/source quality "
    "(4K REMUX > BluRay > WEB-DL >> CAM), reputable P2P groups (Framestor, playBD, FLUX, NTb, CMRG), "
    "HDR/DV/Atmos tags, and seeder health. "
    "Select the single optimal release and provide a concise 1-2 sentence justification. "
    "Return strictly valid JSON matching this schema:\n"
    "{\n"
    '  "query_intent": "string summary of user preferences",\n'
    '  "recommended_title": "exact title of the best release from Candidate Releases",\n'
    '  "recommendation_reason": "concise explanation of why this is the best pick",\n'
    '  "ratings": [\n'
    '    {"title": "exact release title", "score": 85, "note": "concise note"}\n'
    "  ]\n"
    "}"
)

DIAGNOSIS_SYSTEM_PROMPT = (
    "You are a concise media-server DevOps & seedbox diagnostician. "
    'Respond ONLY with JSON matching {"summary": str, "recommended_actions": [str, ...]}. '
    "Never advise deleting files marked seeding/hardlinked."
)


def compress_candidates_for_llm(
    releases: list[dict[str, Any]],
    top_n: int = 8,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], str]:
    """Pre-filter releases down to top_n candidates with minimal LLM payload fields."""
    if not releases:
        return [], [], ""

    def _score_key(r: dict[str, Any]) -> tuple[float, int]:
        m_score = r.get("muuvies_score")
        if m_score is not None:
            return (float(m_score), int(r.get("seeders", 0)))
        q_score = r.get("quality_score")
        if q_score is None:
            attrs = parse_release_attributes(r.get("title", ""))
            q_score = 80 if attrs["source"] == "REMUX" else 65 if attrs["source"] == "BluRay" else 50
        return (float(q_score), int(r.get("seeders", 0)))

    top_originals = sorted(releases, key=_score_key, reverse=True)[:top_n]
    compressed: list[dict[str, Any]] = []
    hash_inputs: list[dict[str, Any]] = []

    for r in top_originals:
        title = str(r.get("title", ""))
        raw_badges = r.get("badges") or []
        tags: list[str] = []
        for b in raw_badges:
            if isinstance(b, QualityBadge):
                tags.append(b.label)
            elif isinstance(b, dict) and b.get("label"):
                tags.append(str(b["label"]))
            elif isinstance(b, str):
                tags.append(b)
        if not tags:
            tags = parse_release_attributes(title)["tags"]

        size_bytes = int(r.get("size") or 0)
        size_gb = round(size_bytes / (1024**3), 2) if size_bytes > 0 else 0.0
        entry = {
            "title": title,
            "size_gb": size_gb,
            "seeders": int(r.get("seeders", 0)),
            "indexer": str(r.get("indexer", "Unknown")),
            "tags": tags,
        }
        compressed.append(entry)
        hash_inputs.append(
            {
                "guid": str(r.get("guid", "")),
                "title": title,
                "size_gb": size_gb,
            }
        )

    digest = hashlib.sha256(json.dumps(hash_inputs, sort_keys=True, separators=(",", ":")).encode("utf-8")).hexdigest()[
        :24
    ]
    return top_originals, compressed, digest


def build_curator_user_content(
    query: str,
    candidates_summary: list[dict[str, Any]],
    library_items: list[dict[str, Any]],
    user_content_override: str | None = None,
) -> str:
    if user_content_override:
        return user_content_override
    return (
        f'User Search Query: "{query}"\n\n'
        f"Candidate Releases:\n{json.dumps(candidates_summary, separators=(',', ':'))}\n\n"
        f"Existing Library Items:\n{json.dumps([it.get('title') for it in library_items[:8]])}"
    )


def enrich_and_score_heuristically(
    query: str,
    releases: list[dict[str, Any]],
    library_items: list[dict[str, Any]],
) -> tuple[list[dict[str, Any]], SmartRankingSummary | None]:
    """Synchronously score and badge releases in 0ms without blocking on LLM inference."""
    if not releases:
        return [], None

    wants_4k = bool(re.search(r"\b(?:4k|2160p|uhd)\b", query or "", re.IGNORECASE))

    enriched: list[dict[str, Any]] = []
    for r in releases:
        item = dict(r)
        attrs = parse_release_attributes(item["title"])
        item_badges = list(attrs["badges"])

        in_lib, lib_note, lib_stream_id = find_library_match(item["title"], library_items)
        item["in_library"] = in_lib
        item["library_item_title"] = lib_note
        item["library_item_id"] = lib_stream_id
        if in_lib:
            item_badges.insert(0, QualityBadge(label="In Library", color="yellow"))

        score = 50
        if attrs["source"] == "REMUX":
            score += 30
        elif attrs["source"] == "BluRay":
            score += 20
        elif attrs["source"] == "WEB-DL":
            score += 15
        elif attrs["source"] == "CAM/TS":
            score -= 40

        if attrs["resolution"] == "4K 2160p":
            score += 20 if wants_4k else 5
        elif wants_4k:
            score -= 10
        elif attrs["resolution"] == "1080p":
            score += 3

        if attrs["has_dv"] or attrs["has_hdr"]:
            score += 4
        if attrs["has_premium_audio"]:
            score += 3
        if attrs.get("group") in REPUTABLE_GROUPS:
            score += 10

        seeders = item.get("seeders", 0)
        if seeders > 20:
            score += 10
        elif seeders == 0:
            score -= 25

        if item.get("muuvies_score") is not None:
            m_score = float(item["muuvies_score"])
            item["muuvies_score"] = round(m_score, 1)
            item["quality_score"] = max(1, min(100, round(m_score)))
        else:
            item["quality_score"] = max(1, min(100, score))
        item["res"] = attrs["resolution"]
        item["badges"] = item_badges
        item["ai_pick"] = False
        item["ai_analysis"] = None
        enriched.append(item)

    sorted_by_score = sorted(
        enriched,
        key=lambda x: (
            float((x.get("muuvies_score") if x.get("muuvies_score") is not None else x.get("quality_score", 0)) or 0),
            int(x.get("seeders") or 0),
        ),
        reverse=True,
    )
    summary: SmartRankingSummary | None = None
    if sorted_by_score:
        top_pick = sorted_by_score[0]
        top_pick["ai_pick"] = True
        score_label = (
            f"WSM {top_pick['muuvies_score']}" if top_pick.get("muuvies_score") is not None else "heuristic scoring"
        )
        reason = (
            f"Ranked #1 by {score_label}: {top_pick.get('size_formatted', '')} "
            f"release with {top_pick.get('seeders', 0)} seeders on {top_pick.get('indexer', 'Unknown')}."
        )
        top_pick["ai_analysis"] = reason
        summary = SmartRankingSummary(
            ai_active=False,
            query_intent="Deterministic WSM + Heuristic Ranking",
            recommended_guid=top_pick.get("guid"),
            recommended_title=top_pick.get("title"),
            recommendation_reason=reason,
            model_used="Heuristic Rules Engine",
        )

    return enriched, summary


def heuristic_maintenance_triage(report: dict[str, Any]) -> dict[str, Any]:
    actions: list[str] = []
    stalled = report.get("stalled_torrents") or []
    arr_warns = report.get("arr_warnings") or []
    idx_issues = report.get("indexer_issues") or []
    dups = report.get("duplicates") or []
    reclaim_gb = report.get("reclaimable_gb") or 0.0
    locked_gb = report.get("seeding_locked_gb") or 0.0

    if arr_warns:
        actions.append(
            f"Use Blacklist & Re-Search on {len(arr_warns)} flagged *arr queue item(s) "
            "to swap stalled/mismatched releases."
        )
    if stalled:
        actions.append(f"Inspect or replace {len(stalled)} qBittorrent download(s) stalled >6h with 0 seeds.")
    for idx in idx_issues[:3]:
        kind = idx.get("kind")
        name = idx.get("indexer")
        if kind == "auth_expired":
            actions.append(f"Refresh session cookies / credentials in Prowlarr for {name} (HTTP 401/403).")
        elif kind == "rate_limited":
            actions.append(f"Wait out cooldown or reduce query rate on {name} (HTTP 429).")
        else:
            actions.append(f"Check connectivity/proxy tunnel for {name}: {idx.get('message', '')[:80]}.")
    if dups or reclaim_gb > 0:
        actions.append(
            f"Safe duplicate cleanup can reclaim {reclaim_gb:.2f} GB while leaving "
            f"{locked_gb:.2f} GB actively seeding untouched."
        )
    if not actions:
        actions.append("All seedbox queues, Prowlarr indexers, and library storage look healthy.")

    summary = (
        f"Detected {report.get('issue_count', 0)} active issue(s): "
        f"{len(stalled)} stalled torrents, {len(arr_warns)} *arr queue alerts, "
        f"{len(idx_issues)} indexer warning(s), {len(dups)} duplicate group(s)."
    )
    return {
        "ai_active": False,
        "model_used": "Heuristic Diagnostic Engine",
        "summary": summary,
        "recommended_actions": actions,
    }
