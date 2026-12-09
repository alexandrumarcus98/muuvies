"""Direct-play latency: SFTP metadata/handle reuse, read-ahead, validators, qB skips."""

from __future__ import annotations

import stat as stat_mod
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest
import pytest_asyncio
from httpx import ASGITransport, AsyncClient

from backend.app.config import settings
from backend.app.database import init_db
from backend.app.main import app
from backend.app.routers import stream as stream_router
from backend.app.services import streaming
from backend.app.services.streaming import (
    create_stream_token,
    effective_range,
    media_validators,
    verify_stream_token,
)

MIB = 1024 * 1024
DATA = bytes(range(256)) * (3 * MIB // 256 + 77)  # ~3 MiB, not chunk-aligned


@pytest_asyncio.fixture(autouse=True)
async def _reset():
    await init_db()
    stream_router._qb_window_cache.clear()
    streaming._sftp_meta_cache.clear()
    await streaming._sftp_handles.clear()
    yield
    streaming._sftp_meta_cache.clear()
    await streaming._sftp_handles.clear()


class _FakeFile:
    def __init__(self, sftp: _FakeSftp) -> None:
        self.sftp = sftp
        self.closed = False

    async def read(self, size: int, offset: int) -> bytes:
        self.sftp.reads.append((offset, size))
        if self.sftp.fail_reads:
            raise ConnectionResetError("link dropped")
        return DATA[offset : offset + size]

    async def close(self) -> None:
        self.closed = True


class _FakeSftp:
    def __init__(self) -> None:
        self.stats = 0
        self.opens = 0
        self.reads: list[tuple[int, int]] = []
        self.fail_reads = False

    async def stat(self, path: str):
        self.stats += 1
        return SimpleNamespace(permissions=stat_mod.S_IFREG | 0o644, size=len(DATA), mtime=1_700_000_000)

    async def open(self, path: str, mode: str):
        self.opens += 1
        return _FakeFile(self)


class _FakePool:
    def __init__(self, sftp: _FakeSftp) -> None:
        self.sftp = sftp
        self.active = 0
        self.invalidated = 0

    def begin_stream(self) -> None:
        self.active += 1

    def end_stream(self) -> None:
        self.active -= 1

    def touch(self) -> None:
        pass

    async def acquire(self):
        return self.sftp

    async def invalidate(self, bad=None) -> None:
        self.invalidated += 1
        self.sftp = _FakeSftp()  # the pool reconnects with a fresh session


@pytest.fixture
def fake_sftp(monkeypatch):
    sftp = _FakeSftp()
    pool = _FakePool(sftp)
    monkeypatch.setattr(streaming, "_sftp_pool", pool)
    monkeypatch.setattr(streaming, "_resolve_seedbox_sftp_path", lambda raw: raw)
    return pool


async def _drain(res) -> tuple[int, dict, bytes]:
    code, headers, _mime, gen = res
    body = b"".join([chunk async for chunk in gen])
    return code, headers, body


def test_media_validators_and_if_range():
    etag, last_mod = media_validators("/m/a.mkv", 10, 1_700_000_000)
    assert etag.startswith('"') and etag.endswith('"')
    assert "/m/a.mkv" not in etag
    assert last_mod == "Tue, 14 Nov 2023 22:13:20 GMT"
    assert media_validators("/m/a.mkv", 11, 1_700_000_000)[0] != etag

    assert effective_range("bytes=0-", None, etag, last_mod) == "bytes=0-"
    assert effective_range("bytes=0-", etag, etag, last_mod) == "bytes=0-"
    assert effective_range("bytes=0-", last_mod, etag, last_mod) == "bytes=0-"
    # Stale validator: ignore the Range and send the whole (changed) file.
    assert effective_range("bytes=0-", '"other"', etag, last_mod) is None
    assert effective_range("bytes=0-", f"W/{etag}", etag, last_mod) is None
    assert effective_range(None, etag, etag, last_mod) is None


async def test_sftp_stream_small_first_read_then_large_read_ahead(fake_sftp):
    res = await streaming.open_sftp_range_stream("/srv/m/movie.mp4", "bytes=0-")
    code, headers, body = await _drain(res)
    assert code == 206
    assert body == DATA
    assert headers["Content-Range"] == f"bytes 0-{len(DATA) - 1}/{len(DATA)}"
    assert headers["ETag"] and headers["Last-Modified"]
    sizes = [size for _off, size in fake_sftp.sftp.reads]
    assert sizes[0] == streaming.SFTP_FIRST_CHUNK_SIZE
    assert all(s == streaming.SFTP_CHUNK_SIZE for s in sizes[1:-1])
    assert sum(sizes) == len(DATA)
    assert fake_sftp.active == 0


async def test_sftp_stream_reuses_stat_and_handle_across_ranges(fake_sftp):
    first = await _drain(await streaming.open_sftp_range_stream("/srv/m/movie.mp4", "bytes=0-99"))
    second = await _drain(await streaming.open_sftp_range_stream("/srv/m/movie.mp4", "bytes=2000000-2000099"))
    assert first[2] == DATA[:100]
    assert second[2] == DATA[2_000_000:2_000_100]
    assert second[1]["ETag"] == first[1]["ETag"]
    # One stat and one open for both requests: a seek costs only the read.
    assert fake_sftp.sftp.stats == 1
    assert fake_sftp.sftp.opens == 1


async def test_sftp_stream_meta_cache_expires(fake_sftp, monkeypatch):
    await _drain(await streaming.open_sftp_range_stream("/srv/m/movie.mp4", "bytes=0-9"))
    monkeypatch.setattr(streaming, "SFTP_META_TTL_SECONDS", 0.0)
    await _drain(await streaming.open_sftp_range_stream("/srv/m/movie.mp4", "bytes=0-9"))
    assert fake_sftp.sftp.stats == 2


async def test_sftp_stream_if_range_mismatch_sends_full_file(fake_sftp):
    res = await streaming.open_sftp_range_stream("/srv/m/movie.mp4", "bytes=10-19", if_range='"stale"')
    code, headers, body = await _drain(res)
    assert code == 200
    assert "Content-Range" not in headers
    assert headers["Content-Length"] == str(len(DATA))
    assert body == DATA


async def test_sftp_stream_read_error_drops_session_and_handle(fake_sftp):
    await _drain(await streaming.open_sftp_range_stream("/srv/m/movie.mp4", "bytes=0-9"))
    broken = fake_sftp.sftp
    broken.fail_reads = True
    res = await streaming.open_sftp_range_stream("/srv/m/movie.mp4", "bytes=0-9")
    with pytest.raises(ConnectionResetError):
        await _drain(res)
    assert fake_sftp.invalidated == 1
    assert fake_sftp.active == 0
    assert "/srv/m/movie.mp4" not in streaming._sftp_meta_cache

    # The next request re-stats and re-opens on the new session.
    code, _h, body = await _drain(await streaming.open_sftp_range_stream("/srv/m/movie.mp4", "bytes=0-9"))
    assert (code, body) == (206, DATA[:10])
    assert fake_sftp.sftp is not broken
    assert (fake_sftp.sftp.stats, fake_sftp.sftp.opens) == (1, 1)


async def test_sftp_stream_client_disconnect_stops_read_ahead(fake_sftp):
    res = await streaming.open_sftp_range_stream("/srv/m/movie.mp4", "bytes=0-")
    _code, _headers, _mime, gen = res
    first = await gen.__anext__()
    assert first == DATA[: streaming.SFTP_FIRST_CHUNK_SIZE]
    await gen.aclose()
    # Read-ahead stays bounded and stops once the response is dropped.
    reads_after_close = len(fake_sftp.sftp.reads)
    assert reads_after_close <= streaming.SFTP_READ_AHEAD_CHUNKS + 2
    assert fake_sftp.active == 0


def test_file_cache_headers_policy():
    base = {"ETag": '"x"', "Last-Modified": "y"}
    assert stream_router._file_cache_headers(dict(base), {}, False)["Cache-Control"] == "private, max-age=3600"
    adult = stream_router._file_cache_headers(dict(base), {"is_adult": True}, False)
    assert adult["Cache-Control"] == "no-store"
    dl = stream_router._file_cache_headers(dict(base), {}, True)
    assert dl == {"Cache-Control": "no-store"}


async def test_local_file_stream_sends_validators_and_honours_if_range(tmp_path: Path):
    media = tmp_path / "clip.mp4"
    media.write_bytes(b"0123456789")
    tok = create_stream_token({"item_id": "radarr:1", "is_adult": False, "file_path": str(media)})
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        with patch.object(settings, "STREAM_MEDIA_ROOT", str(tmp_path)):
            first = await client.get(f"/api/stream/file/{tok}", headers={"Range": "bytes=2-4"})
            assert first.status_code == 206
            assert first.content == b"234"
            assert first.headers["cache-control"] == "private, max-age=3600"
            etag = first.headers["etag"]

            same = await client.get(f"/api/stream/file/{tok}", headers={"Range": "bytes=2-4", "If-Range": etag})
            assert same.status_code == 206

            stale = await client.get(f"/api/stream/file/{tok}", headers={"Range": "bytes=2-4", "If-Range": '"old"'})
            assert stale.status_code == 200
            assert stale.content == b"0123456789"


async def test_complete_torrent_window_is_cached_longer(monkeypatch):
    clock = [1000.0]
    monkeypatch.setattr(stream_router.time, "monotonic", lambda: clock[0])
    get_torrent = AsyncMock(return_value={"save_path": "/srv/t", "progress": 1.0})
    monkeypatch.setattr(stream_router.qb_client, "get_torrent", get_torrent)
    monkeypatch.setattr(
        stream_router.qb_client,
        "get_torrent_files",
        AsyncMock(return_value=[{"name": "M/movie.mp4", "size": 100, "progress": 1.0}]),
    )
    qb_hash = "cd" * 20
    win = await stream_router._qb_stream_window(qb_hash)
    assert win and win["complete"]
    clock[0] += 30.0  # past the 2 s downloading TTL, inside the complete TTL
    await stream_router._qb_stream_window(qb_hash)
    assert get_torrent.await_count == 1
    clock[0] += stream_router._QB_COMPLETE_WINDOW_TTL
    await stream_router._qb_stream_window(qb_hash)
    assert get_torrent.await_count == 2


async def test_manifest_token_skips_qb_for_finished_torrent(monkeypatch):
    qb_hash = "ab" * 20
    monkeypatch.setattr(
        "backend.app.services.streaming.qb_client.get_queue",
        AsyncMock(
            return_value=[{"hash": qb_hash, "name": "Movie.2024.2160p", "category": "movies", "content_path": "/x"}]
        ),
    )
    monkeypatch.setattr(
        stream_router.qb_client, "get_torrent", AsyncMock(return_value={"save_path": "/srv/t", "progress": 1.0})
    )
    files = AsyncMock(return_value=[{"name": "M/movie.mp4", "size": 100, "progress": 1.0}])
    monkeypatch.setattr(stream_router.qb_client, "get_torrent_files", files)
    monkeypatch.setattr(settings, "JELLYFIN_API_KEY", "")

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        login = await client.post(
            "/api/auth/login",
            json={"username": settings.ADMIN_USERNAME, "password": settings.ADMIN_PASSWORD},
        )
        assert login.status_code == 200
        res = await client.get(f"/api/stream/qb:{qb_hash}/manifest")
    assert res.status_code == 200
    assert res.json()["downloading"] is False
    payload = verify_stream_token(res.json()["direct_url"].rsplit("/", 1)[-1])
    assert payload is not None
    assert payload["qb_hash"] == ""
    assert payload["file_path"] == "/srv/t/M/movie.mp4"


async def test_sftp_connect_prefers_hardware_aes_gcm(monkeypatch):
    captured: dict = {}

    class _Conn:
        def is_closed(self) -> bool:
            return False

        async def start_sftp_client(self):
            return object()

        def close(self) -> None:
            pass

    async def _connect(**kwargs):
        captured.update(kwargs)
        return _Conn()

    monkeypatch.setattr(streaming, "_get_ssh_credentials", lambda: ("id_ed25519", "known_hosts"))
    monkeypatch.setattr(streaming, "asyncssh", SimpleNamespace(connect=_connect))
    monkeypatch.setattr(settings, "SEEDBOX_HOST", "seedbox.example.invalid")
    monkeypatch.setattr(settings, "SEEDBOX_USER", "seedbox")
    pool = streaming._SFTPPool(max_sessions=1, idle_seconds=0)
    try:
        await pool.acquire()
    finally:
        await pool.invalidate()
    algs = captured["encryption_algs"]
    assert algs[:2] == ["aes256-gcm@openssh.com", "aes128-gcm@openssh.com"]
    assert "chacha20-poly1305@openssh.com" in algs
