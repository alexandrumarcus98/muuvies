"""Property-based tests for search scoring and release-title parsing."""

from __future__ import annotations

from hypothesis import given, settings
from hypothesis import strategies as st

from backend.app.services.search_scoring import (
    _detect_res_bucket,
    deduplicate_and_score_results,
    matches_format_filter,
)
from backend.app.services.tmdb import ParsedMediaQuery, parse_release_query

_TITLE_STRATEGY = st.text(max_size=120)
_CATEGORY_STRATEGY = st.sampled_from(["All", "Movies", "TV", "Adult", "", "unknown"])


@given(title=_TITLE_STRATEGY, category=_CATEGORY_STRATEGY)
@settings(max_examples=75, deadline=None)
def test_parse_release_query_never_crashes(title: str, category: str):
    parsed = parse_release_query(title, category=category)
    assert isinstance(parsed, ParsedMediaQuery)
    assert parsed.kind in {"movie", "tv", "multi"}
    assert isinstance(parsed.title, str)


@given(title=_TITLE_STRATEGY)
@settings(max_examples=75, deadline=None)
def test_detect_res_bucket_never_crashes(title: str):
    res = _detect_res_bucket(title)
    assert res in {"2160p", "1080p", "720p", "480p"}


@given(
    base_title=st.from_regex(r"[A-Za-z][A-Za-z0-9 ]{2,25}", fullmatch=True),
    res_pair=st.sampled_from(
        [
            ("2160p", "2160p"),
            ("4K", "2160p"),
            ("UHD", "2160p"),
            ("1080p", "1080p"),
            ("720p", "720p"),
            ("480p", "480p"),
        ]
    ),
)
@settings(max_examples=60, deadline=None)
def test_resolution_detection_property(base_title: str, res_pair: tuple[str, str]):
    token, expected_bucket = res_pair
    release_title = f"{base_title.strip()} 2024 {token} WEB-DL x265"
    assert _detect_res_bucket(release_title) == expected_bucket
    assert matches_format_filter({"title": release_title}, expected_bucket) is True


@given(
    seeders_list=st.lists(
        st.integers(min_value=0, max_value=5000),
        min_size=2,
        max_size=8,
    ),
    sizes_gb=st.lists(
        st.integers(min_value=1, max_value=80),
        min_size=2,
        max_size=8,
    ),
)
@settings(max_examples=50, deadline=None)
def test_dedupe_and_score_stable_ordering(seeders_list: list[int], sizes_gb: list[int]):
    n = min(len(seeders_list), len(sizes_gb))
    releases = [
        {
            "guid": f"guid-{i}",
            "title": f"Dune.Part.Two.2024.{i}.1080p.WEB-DL.DDP5.1.H264-GRP",
            "indexer": "MockIdx",
            "category": "Movies",
            "size": sizes_gb[i] * 1024**3,
            "seeders": seeders_list[i],
            "leechers": 1,
        }
        for i in range(n)
    ]

    forward = deduplicate_and_score_results("Dune Part Two", [dict(r) for r in releases], "Movies")
    reversed_in = deduplicate_and_score_results("Dune Part Two", [dict(r) for r in reversed(releases)], "Movies")

    scores = [float(r["muuvies_score"]) for r in forward]
    assert scores == sorted(scores, reverse=True)
    assert [(r["muuvies_score"], r["seeders"]) for r in forward] == [
        (r["muuvies_score"], r["seeders"]) for r in reversed_in
    ]
