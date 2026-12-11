"""Subtitles for the theater player: sidecar files, embedded tracks, endpoints and vault gating."""

from __future__ import annotations

import asyncio
import shutil
import subprocess
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path
from unittest.mock import AsyncMock, patch

import pytest
import pytest_asyncio
from httpx import ASGITransport, AsyncClient

from backend.app.config import settings
from backend.app.database import init_db
from backend.app.main import app
from backend.app.services import subtitles
from backend.app.services.streaming import create_stream_token

SRT = "1\r\n00:00:01,000 --> 00:00:02,500\r\nHello there\r\n\r\n2\r\n0:00:03,000 --> 0:00:04,000\r\nBye\r\n"
HAS_FFMPEG = bool(shutil.which("ffmpeg") and shutil.which("ffprobe"))


@pytest_asyncio.fixture(autouse=True)
async def _setup(tmp_path, monkeypatch):
    await init_db()
    # Only the subtitle cache moves: DATA_DIR also holds the key that signs stream tokens.
    monkeypatch.setattr(subtitles, "_cache_root", lambda: tmp_path / "subtitle-cache")
    monkeypatch.setattr(settings, "STREAM_MEDIA_ROOT", str(tmp_path / "media"))
    (tmp_path / "media").mkdir()
    yield
    await subtitles.cancel_extractions()


def _token(path: Path, *, is_adult: bool = False, qb_hash: str = "") -> str:
    return create_stream_token(
        {"item_id": "radarr:1", "is_adult": is_adult, "file_path": str(path), "qb_hash": qb_hash}
    )


@asynccontextmanager
async def _client(*, login: bool = True) -> AsyncIterator[AsyncClient]:
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        if login:
            res = await client.post(
                "/api/auth/login",
                json={"username": settings.ADMIN_USERNAME, "password": settings.ADMIN_PASSWORD},
            )
            assert res.status_code == 200
        yield client


# --- pure helpers -----------------------------------------------------------


def test_srt_to_vtt_converts_timestamps_and_line_endings():
    vtt = subtitles.srt_to_vtt("﻿" + SRT)
    assert vtt.startswith("WEBVTT\n\n")
    assert "00:00:01.000 --> 00:00:02.500" in vtt
    assert "00:00:03.000 --> 00:00:04.000" in vtt
    assert "\r" not in vtt


@pytest.mark.parametrize(
    ("name", "language", "sdh", "forced"),
    [
        ("Movie.2020.1080p.en.srt", "en", False, False),
        ("Movie.2020.1080p.eng.SDH.srt", "en", True, False),
        ("Movie.2020.1080p.ro.forced.srt", "ro", False, True),
        ("2_English.srt", "en", False, False),
        ("Movie.2020.1080p.srt", None, False, False),
    ],
)
def test_sidecar_attrs(name, language, sdh, forced):
    attrs = subtitles._sidecar_attrs(name, "Movie.2020.1080p")
    assert (attrs["language"], attrs["sdh"], attrs["forced"]) == (language, sdh, forced)


def test_decode_falls_back_to_legacy_code_page():
    raw = "Ce faci, ţară?".encode("cp1250")
    assert subtitles._decode_subtitle(raw, "ro") == "Ce faci, ţară?"
    assert subtitles._decode_subtitle("ok".encode("utf-8-sig"), None) == "ok"


def test_embedded_tracks_keep_text_codecs_only():
    streams = [
        {"index": 2, "codec_name": "subrip", "tags": {"language": "eng"}, "disposition": {"forced": 0}},
        {"index": 3, "codec_name": "subrip", "tags": {"language": "eng", "title": "SDH"}, "disposition": {}},
        {"index": 4, "codec_name": "hdmv_pgs_subtitle", "tags": {"language": "fre"}},
        {"index": 5, "codec_name": "ass", "tags": {"language": "rum"}, "disposition": {"forced": 1}},
    ]
    tracks = subtitles._embedded_tracks(streams)
    assert [t["id"] for t in tracks] == ["e2", "e3", "e5"]
    assert tracks[1]["sdh"] is True
    assert (tracks[2]["language"], tracks[2]["forced"]) == ("ro", True)
    assert subtitles._track_label(tracks[0]) == "English · built-in"
    assert "SDH" in subtitles._track_label(tracks[1])


# --- sidecar files through the endpoints -----------------------------------


@pytest.mark.asyncio
async def test_lists_and_serves_sidecar_files(tmp_path):
    movie_dir = tmp_path / "media" / "Movie.2020"
    (movie_dir / "Subs").mkdir(parents=True)
    video = movie_dir / "Movie.2020.mkv"
    video.write_bytes(b"\0" * 1024)
    (movie_dir / "Movie.2020.en.srt").write_text(SRT)
    (movie_dir / "Subs" / "3_Romanian.srt").write_bytes("1\n00:00:01,000 --> 00:00:02,000\nŢară\n".encode("cp1250"))
    (movie_dir / "notes.txt").write_text("not a subtitle")
    tok = _token(video)

    with patch.object(subtitles, "ffmpeg_available", return_value=False):
        async with _client() as client:
            res = await client.get(f"/api/stream/subtitles/{tok}")
            assert res.status_code == 200
            body = res.json()
            assert body["extracting"] is False
            by_lang = {t["language"]: t for t in body["tracks"]}
            assert set(by_lang) == {"en", "ro"}
            assert all(t["source"] == "file" and t["status"] == "ready" for t in body["tracks"])

            vtt = await client.get(by_lang["en"]["url"])
            assert vtt.status_code == 200
            assert vtt.headers["content-type"].startswith("text/vtt")
            assert vtt.headers["cache-control"] == "private, max-age=3600"
            assert "00:00:01.000 --> 00:00:02.500" in vtt.text

            ro = await client.get(by_lang["ro"]["url"])
            assert "Ţară" in ro.text

            missing = await client.get(f"/api/stream/subtitles/{tok}/f99.vtt")
            assert missing.status_code == 404
            bad_id = await client.get(f"/api/stream/subtitles/{tok}/..%2Fx.vtt")
            assert bad_id.status_code == 404


@pytest.mark.asyncio
async def test_episode_pack_only_matches_its_own_subs(tmp_path):
    season = tmp_path / "media" / "Show.S01"
    (season / "Subs" / "Show.S01E01").mkdir(parents=True)
    ep1 = season / "Show.S01E01.mkv"
    ep1.write_bytes(b"\0")
    (season / "Show.S01E02.mkv").write_bytes(b"\0")
    (season / "Show.S01E02.en.srt").write_text(SRT)
    (season / "Subs" / "Show.S01E01" / "2_English.srt").write_text(SRT)
    with patch.object(subtitles, "ffmpeg_available", return_value=False):
        tracks = await subtitles.list_tracks(str(ep1), downloading=False)
    assert [t["language"] for t in tracks] == ["en"]


@pytest.mark.asyncio
async def test_locked_vault_hides_adult_subtitles(tmp_path):
    video = tmp_path / "media" / "clip.mp4"
    video.write_bytes(b"\0")
    (tmp_path / "media" / "clip.en.srt").write_text(SRT)
    tok = _token(video, is_adult=True)
    async with _client() as client:
        assert (await client.get(f"/api/stream/subtitles/{tok}")).status_code == 404
        assert (await client.get(f"/api/stream/subtitles/{tok}/f0.vtt")).status_code == 404


@pytest.mark.asyncio
async def test_needs_a_session_and_a_valid_token(tmp_path):
    video = tmp_path / "media" / "Movie.mkv"
    video.write_bytes(b"\0")
    async with _client(login=False) as client:
        assert (await client.get(f"/api/stream/subtitles/{_token(video)}")).status_code == 401
    async with _client() as client:
        assert (await client.get("/api/stream/subtitles/f1.nope")).status_code == 401


def test_subtitle_urls_are_redacted_in_request_logs():
    from backend.app.middleware.request_id import _scrub_log_path

    assert _scrub_log_path("/api/stream/subtitles/f1.secret/e2.vtt") == "/api/stream/subtitles/[REDACTED]"


# --- embedded tracks ---------------------------------------------------------


@pytest.mark.asyncio
async def test_unfinished_download_skips_embedded_probe(tmp_path):
    video = tmp_path / "media" / "Movie.mkv"
    video.write_bytes(b"\0")
    probe = AsyncMock(return_value=[])
    with patch.object(subtitles, "_probe_streams", probe):
        assert await subtitles.list_tracks(str(video), downloading=True) == []
    probe.assert_not_called()


@pytest.mark.asyncio
async def test_partial_track_is_served_while_extracting(tmp_path):
    video = tmp_path / "media" / "Movie.mkv"
    video.write_bytes(b"\0" * 100)
    streams = [{"index": 2, "codec_name": "subrip", "tags": {"language": "eng"}}]
    gate = asyncio.Event()

    async def fake_extract(media, indexes):
        job = subtitles._jobs[media.key]
        job.fed = 40
        part = subtitles._embedded_paths(subtitles._cache_root() / media.key, 2)[1]
        part.write_text("WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nfirst\n")
        await gate.wait()
        part.replace(subtitles._embedded_paths(subtitles._cache_root() / media.key, 2)[0])
        subtitles._jobs.pop(media.key, None)

    tok = _token(video)
    with (
        patch.object(subtitles, "ffmpeg_available", return_value=True),
        patch.object(subtitles, "_probe_streams", AsyncMock(return_value=streams)),
        patch.object(subtitles, "_extract_embedded", fake_extract),
    ):
        async with _client() as client:
            body = (await client.get(f"/api/stream/subtitles/{tok}")).json()
            await asyncio.sleep(0)
            body = (await client.get(f"/api/stream/subtitles/{tok}")).json()
            assert body["extracting"] is True
            track = body["tracks"][0]
            assert (track["id"], track["status"], track["progress"]) == ("e2", "extracting", 40.0)

            partial = await client.get(track["url"])
            assert partial.status_code == 200
            assert partial.headers["cache-control"] == "no-store"
            assert "first" in partial.text

            gate.set()
            await asyncio.sleep(0.05)
            body = (await client.get(f"/api/stream/subtitles/{tok}")).json()
            assert body["tracks"][0]["status"] == "ready"
            done = await client.get(track["url"])
            assert done.headers["cache-control"] == "private, max-age=3600"


@pytest.mark.asyncio
async def test_failed_extraction_is_not_retried(tmp_path):
    video = tmp_path / "media" / "Movie.mkv"
    video.write_bytes(b"\0")
    streams = [{"index": 2, "codec_name": "subrip", "tags": {"language": "eng"}}]
    extract = AsyncMock()
    with (
        patch.object(subtitles, "ffmpeg_available", return_value=True),
        patch.object(subtitles, "_probe_streams", AsyncMock(return_value=streams)),
        patch.object(subtitles, "_extract_embedded", extract),
    ):
        media = await subtitles.resolve_media_file(str(video))
        assert media is not None
        cache_dir = subtitles._cache_root() / media.key
        cache_dir.mkdir(parents=True)
        (cache_dir / "failed").write_text("boom")
        tracks = await subtitles.list_tracks(str(video), downloading=False)
    assert tracks[0]["status"] == "failed"
    extract.assert_not_called()


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg is not installed")
@pytest.mark.asyncio
async def test_real_ffmpeg_extracts_embedded_tracks(tmp_path):
    media_dir = tmp_path / "media"
    srt = tmp_path / "in.srt"
    srt.write_text(SRT)
    video = media_dir / "Movie.mkv"
    subprocess.run(  # noqa: S603, ASYNC221
        [  # noqa: S607
            "ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=c=black:s=64x64:d=5",
            "-i", str(srt), "-map", "0", "-map", "1", "-c:v", "mpeg4", "-c:s", "srt",
            "-metadata:s:s:0", "language=eng", str(video),
        ],
        check=True,
    )  # fmt: skip
    tracks = await subtitles.list_tracks(str(video), downloading=False)
    assert [(t["id"], t["language"]) for t in tracks] == [("e1", "en")]
    for _ in range(100):
        await asyncio.sleep(0.05)
        tracks = await subtitles.list_tracks(str(video), downloading=False)
        if tracks[0]["status"] == "ready":
            break
    assert tracks[0]["status"] == "ready"
    result = await subtitles.read_track(str(video), "e1")
    assert result is not None
    text, complete = result
    assert complete
    assert text.startswith("WEBVTT")
    # ffmpeg leaves out the hours while they are zero; that is valid WebVTT.
    assert "00:01.000 --> 00:02.500" in text
    assert "Hello there" in text
