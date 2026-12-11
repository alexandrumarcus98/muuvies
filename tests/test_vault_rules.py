"""Adult torrent detection is shared by every vault-gated path (services/vault_rules.py)."""

from __future__ import annotations

from unittest.mock import AsyncMock

import pytest
import pytest_asyncio
from httpx import ASGITransport, AsyncClient

from backend.app.config import settings
from backend.app.database import init_db
from backend.app.main import app
from backend.app.routers import stream as stream_router
from backend.app.services.cache import queue_cache, telemetry_cache
from backend.app.services.vault_rules import is_adult_category, is_adult_release_name, is_adult_torrent

ADULT_MANUAL_HASH = "a1" * 20
XXX_NAME_HASH = "b2" * 20
NORMAL_HASH = "c3" * 20

TORRENTS = [
    {
        "hash": ADULT_MANUAL_HASH,
        "name": "Studio_12345_2160P.mp4",
        "category": "adult-manual",
        "content_path": "/home/seedbox/torrents/Studio_12345_2160P.mp4",
        "save_path": "/home/seedbox/torrents",
        "progress": 1.0,
        "state": "uploading",
        "size": 100,
    },
    {
        "hash": XXX_NAME_HASH,
        "name": "Some.Site.24.02.03.Scene.Title.XXX.2160p.MP4-GRP",
        "category": "",
        "content_path": "/home/seedbox/torrents/x.mp4",
        "save_path": "/home/seedbox/torrents",
        "progress": 1.0,
        "state": "uploading",
        "size": 100,
    },
    {
        "hash": NORMAL_HASH,
        "name": "Dexter.Resurrection.S02E05.2160p.WEB-DL.mkv",
        "category": "tv shows",
        "content_path": "/home/seedbox/torrents/d.mkv",
        "save_path": "/home/seedbox/torrents",
        "progress": 1.0,
        "state": "uploading",
        "size": 100,
    },
]


@pytest_asyncio.fixture(autouse=True)
async def _db():
    await init_db()
    stream_router._qb_window_cache.clear()
    queue_cache.clear()
    telemetry_cache.clear()
    yield


@pytest.mark.parametrize(
    "category",
    ["adult", "Adult", "adult-manual", "adult/4K", "adult_manual", "xxx", "XXX-HD", "porn", "whisparr", " adult "],
)
def test_adult_categories(category):
    assert is_adult_category(category)


@pytest.mark.parametrize("category", ["", None, "movies", "tv shows", "shows", "radarr", "tv-sonarr", "Middlesex"])
def test_normal_categories(category):
    assert not is_adult_category(category)


@pytest.mark.parametrize(
    "name",
    [
        "Some.Site.24.02.03.Scene.XXX.2160p.MP4-GRP",
        "Studio_XXX_2160P.mp4",
        "Scene Title XXX 1080p",
        "[XXX] Something.mp4",
    ],
)
def test_adult_release_names(name):
    assert is_adult_release_name(name)


@pytest.mark.parametrize(
    "name",
    [
        "Dexter.Resurrection.S02E05.2160p.WEB-DL.mkv",
        "Superbad.2007.Theatrical.Cut.1080p.mkv",
        "Sex.Education.S01E01.1080p.mkv",
        "Middlesex.2020.1080p.mkv",
        "Triple.X.2002.1080p.BluRay.mkv",
        "Movie.XXXL.2019.1080p",
    ],
)
def test_normal_release_names(name):
    assert not is_adult_release_name(name)


def test_adult_keywords_setting_matches_studio_names(monkeypatch):
    monkeypatch.setattr(settings, "ADULT_INDEXER_KEYWORDS", "studioa, studiob")
    assert is_adult_release_name("STUDIOA_12345_2160P.mp4")
    assert is_adult_release_name("[StudioB].Some.Title.2026.1080p.mp4")
    assert not is_adult_release_name("Superbad.2007.1080p.mkv")


def test_is_adult_torrent_uses_category_tags_name_and_tracker():
    assert is_adult_torrent({"category": "adult-manual", "name": "x.mp4"})
    assert is_adult_torrent({"category": "", "name": "Scene.XXX.2160p.mp4"})
    assert is_adult_torrent({"category": "", "tags": "keep, adult", "name": "x.mp4"})
    assert is_adult_torrent({"category": "", "name": "x.mp4", "tracker": "https://tracker.xxx/announce"})
    assert not is_adult_torrent({"category": "movies", "tags": "keep", "name": "Superbad.2007.1080p.mkv"})


async def _login(client: AsyncClient) -> None:
    res = await client.post(
        "/api/auth/login",
        json={"username": settings.ADMIN_USERNAME, "password": settings.ADMIN_PASSWORD},
    )
    assert res.status_code == 200


@pytest.mark.asyncio
async def test_adult_manual_and_xxx_named_torrents_are_vault_gated(monkeypatch):
    get_queue = AsyncMock(return_value=TORRENTS)
    monkeypatch.setattr("backend.app.services.streaming.qb_client.get_queue", get_queue)
    monkeypatch.setattr(stream_router.qb_client, "get_queue", get_queue)
    monkeypatch.setattr("backend.app.routers.queue.qb_client.get_queue", get_queue)
    monkeypatch.setattr(
        stream_router.qb_client, "get_torrent", AsyncMock(return_value={"save_path": "/srv/t", "progress": 1.0})
    )
    monkeypatch.setattr(
        stream_router.qb_client,
        "get_torrent_files",
        AsyncMock(return_value=[{"name": "M/movie.mp4", "size": 100, "progress": 1.0}]),
    )
    monkeypatch.setattr(settings, "JELLYFIN_API_KEY", "")

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        await _login(client)

        # Locked: both adult torrents are 404 (never 403) and missing from the queue.
        for h in (ADULT_MANUAL_HASH, XXX_NAME_HASH):
            assert (await client.get(f"/api/stream/qb:{h}/manifest")).status_code == 404
            assert (await client.post(f"/api/stream/qb/{h}/stream-mode")).status_code == 404
        queue = await client.get("/api/queue")
        assert queue.status_code == 200
        hashes = {row.get("hash") for row in queue.json()}
        assert NORMAL_HASH in hashes
        assert ADULT_MANUAL_HASH not in hashes and XXX_NAME_HASH not in hashes

        # Progress rows for adult torrents are hidden while locked (saving one needs the vault open).
        progress = {"title": "t", "position_seconds": 10, "duration_seconds": 100}
        locked_save = await client.post(
            "/api/playback/progress", json={"item_id": f"qb:{ADULT_MANUAL_HASH}", **progress}
        )
        assert locked_save.status_code == 404
        assert (await client.post("/api/vault/unlock", json={"pin": settings.VAULT_PIN})).status_code == 200
        for h in (ADULT_MANUAL_HASH, NORMAL_HASH):
            saved = await client.post("/api/playback/progress", json={"item_id": f"qb:{h}", **progress})
            assert saved.status_code == 200
        assert (await client.post("/api/vault/lock")).status_code == 200
        listed = await client.get("/api/playback/progress")
        ids = {row["item_id"] for row in listed.json()["items"]}
        assert f"qb:{NORMAL_HASH}" in ids
        assert f"qb:{ADULT_MANUAL_HASH}" not in ids
        assert (await client.get(f"/api/playback/progress?item_id=qb:{ADULT_MANUAL_HASH}")).status_code == 404

        # Unlocked: the adult-manual torrent plays, and its stream token is marked adult.
        assert (await client.post("/api/vault/unlock", json={"pin": settings.VAULT_PIN})).status_code == 200
        res = await client.get(f"/api/stream/qb:{ADULT_MANUAL_HASH}/manifest")
        assert res.status_code == 200
        assert res.json()["is_adult"] is True
        assert res.json()["vlc_url"] is None  # external players are withheld for adult items

        # A token issued while unlocked stops working once the vault is locked again.
        direct = res.json()["direct_url"]
        await client.post("/api/vault/lock")
        assert (await client.get(direct, headers={"Range": "bytes=0-1"})).status_code == 404
