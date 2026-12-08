"""Tests for Adult Vault pre-download previews: parsers, SSRF, tokens, cache, headers, cross-seed."""

from __future__ import annotations

import json
import logging
import socket
import time
from unittest.mock import AsyncMock

import httpx
import pytest
import pytest_asyncio
from httpx import ASGITransport, AsyncClient

from backend.app.config import settings
from backend.app.database import init_db
from backend.app.main import app
from backend.app.observability import scrub_sentry_event
from backend.app.routers import grab as grab_router
from backend.app.services import adult_preview as ap_svc
from backend.app.services.cache import _PROWLARR_CACHE, search_cache
from backend.app.services.prowlarr import prowlarr_client
from backend.app.services.streaming import (
    create_preview_token,
    create_stream_token,
    verify_preview_token,
    verify_stream_token,
)

_TEST_PREVIEW_SOURCES = json.dumps(
    {
        "ForumVault": {
            "hosts": ["forum-vault.example", "www.forum-vault.example"],
            "parser": "bbcode",
        },
        "GalleryVault": {
            "hosts": ["gallery-vault.example", "www.gallery-vault.example"],
            "parser": "gallery",
            "cover_hint": "cdn-cover.example/p/",
            "shot_hint": "cdn-shots.example/1s/",
            "poster_fallback": True,
        },
    }
)
_TEST_IMAGE_HOSTS = "cdn-cover.example,cdn-shots.example"
_TEST_IMAGE_SUBDOMAIN_HOSTS = "img-host.example"
_TEST_ADULT_KEYWORDS = "forumvault,galleryvault,forum-vault.example,gallery-vault.example"


def _make_image_bytes(kind: str, total_size: int = 5120) -> bytes:
    if kind == "jpeg":
        hdr = b"\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00"
    elif kind == "png":
        hdr = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR"
    elif kind == "webp":
        hdr = b"RIFF\x00\x14\x00\x00WEBPVP8 "
    else:
        raise ValueError(kind)
    return hdr + (b"\x00" * max(0, total_size - len(hdr)))


@pytest_asyncio.fixture(autouse=True)
async def _reset_preview_state(monkeypatch):
    await init_db()
    ap_svc.clear_preview_caches()
    search_cache._store.clear() if hasattr(search_cache, "_store") else None
    _PROWLARR_CACHE.clear() if hasattr(_PROWLARR_CACHE, "clear") else None
    monkeypatch.setattr(settings, "ADULT_PREVIEW_SOURCES_JSON", _TEST_PREVIEW_SOURCES)
    monkeypatch.setattr(settings, "ADULT_PREVIEW_IMAGE_HOSTS", _TEST_IMAGE_HOSTS)
    monkeypatch.setattr(settings, "ADULT_PREVIEW_IMAGE_SUBDOMAIN_HOSTS", _TEST_IMAGE_SUBDOMAIN_HOSTS)
    monkeypatch.setattr(settings, "ADULT_PREVIEW_VIEWER_HOSTS", "")
    monkeypatch.setattr(settings, "ADULT_PREVIEW_VIEWER_SUBDOMAIN_HOSTS", "")
    monkeypatch.setattr(settings, "ADULT_INDEXER_KEYWORDS", _TEST_ADULT_KEYWORDS)
    yield
    ap_svc.clear_preview_caches()


def test_bbcode_and_gallery_html_parsers_and_fail_closed_defaults(monkeypatch):
    pl_html = """
    <html><body>
      <div class="post_body">
        <img src="/forum/images/smiles/icon_mrgreen.gif" />
        <var class="postImg" title="https://forum-vault.example/forum/images/logo.png">&#10;</var>
        <var class="postImg" title="https://evil-tracker.example/beacon.jpg">&#10;</var>
        <var class="postImg" title="https://i99.img-host.example/big/2026/01/cover001.jpg">&#10;</var>
        <var class="postImg" title="https://i99.img-host.example/thumb/2026/01/shot1.jpg">&#10;</var>
        <var class="postImg" title="https://i99.img-host.example/thumb/2026/01/shot2.jpg">&#10;</var>
        <var class="postImg" title="https://i99.img-host.example/thumb/2026/01/shot3.jpg">&#10;</var>
        <var class="postImg" title="https://i99.img-host.example/thumb/2026/01/shot4.jpg">&#10;</var>
        <var class="postImg" title="https://i99.img-host.example/thumb/2026/01/shot5.jpg">&#10;</var>
      </div>
      <div class="post_body">
        <var class="postImg" title="https://i99.img-host.example/big/2026/01/reply_sig.jpg">&#10;</var>
      </div>
    </body></html>
    """
    pl_imgs = ap_svc.parse_bbcode_preview_images(pl_html, "https://forum-vault.example/forum/viewtopic.php?t=1001")
    assert len(pl_imgs) == 5
    assert pl_imgs[0] == {
        "url": "https://i99.img-host.example/big/2026/01/cover001.jpg",
        "role": "cover",
    }
    assert [x["role"] for x in pl_imgs[1:]] == ["shot", "shot", "shot", "shot"]
    assert all("reply_sig" not in x["url"] and "evil-tracker" not in x["url"] for x in pl_imgs)

    xc_html = """
    <html><body>
      <img src="https://cdn-cover.example/p/c01.jpg" />
      <img src="https://unknown-banner.example/ad.jpg" />
      <img src="https://cdn-shots.example/1s/s1.jpg" />
      <img src="https://cdn-shots.example/1s/s2.jpg" />
      <img
        data-src="https://cdn-shots.example/1s/s3.jpg"
        src="data:image/gif;base64,R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw=="
      />
      <img src="https://cdn-shots.example/1s/s4.jpg" />
      <img src="https://cdn-shots.example/1s/s5.jpg" />
    </body></html>
    """
    xc_imgs = ap_svc.parse_gallery_preview_images(
        xc_html,
        "https://gallery-vault.example/torrents/details/1001",
        poster_url="https://cdn-cover.example/p/fallback.jpg",
        cover_hint="cdn-cover.example/p/",
        shot_hint="cdn-shots.example/1s/",
    )
    assert len(xc_imgs) == 5
    assert xc_imgs[0] == {"url": "https://cdn-cover.example/p/c01.jpg", "role": "cover"}
    assert all(x["role"] == "shot" and "cdn-shots.example/1s/" in x["url"] for x in xc_imgs[1:])

    xc_fallback = ap_svc.parse_gallery_preview_images(
        "<html><body><img src='https://cdn-shots.example/1s/s1.jpg' /></body></html>",
        "https://gallery-vault.example/torrents/details/1001",
        poster_url="https://cdn-cover.example/p/fallback.jpg",
        cover_hint="cdn-cover.example/p/",
        shot_hint="cdn-shots.example/1s/",
    )
    assert xc_fallback[0] == {
        "url": "https://cdn-cover.example/p/fallback.jpg",
        "role": "cover",
    }
    assert xc_fallback[1] == {
        "url": "https://cdn-shots.example/1s/s1.jpg",
        "role": "shot",
    }

    # Unconfigured env fails closed cleanly
    monkeypatch.setattr(settings, "ADULT_PREVIEW_SOURCES_JSON", "")
    monkeypatch.setattr(settings, "ADULT_PREVIEW_IMAGE_HOSTS", "")
    monkeypatch.setattr(settings, "ADULT_PREVIEW_IMAGE_SUBDOMAIN_HOSTS", "")
    assert ap_svc.canonical_preview_indexer("ForumVault") is None
    assert ap_svc.is_allowed_page_url("https://forum-vault.example/forum/viewtopic.php?t=1", "ForumVault") is False
    assert ap_svc.is_allowed_image_url("https://cdn-cover.example/p/c01.jpg") is False
    assert ap_svc.get_preview_privacy_hosts() == ()


def test_preview_parsers_upgrade_thumbnails_via_anchors_and_srcset():
    gallery_html = """
    <html><body>
      <a href="https://cdn-cover.example/full/cover_hires.jpg">
        <img src="https://cdn-cover.example/thumb/cover_small.jpg" />
      </a>
      <a href="https://evil-outside.example/payload.jpg">
        <img
          srcset="https://cdn-shots.example/1s/s1_320.jpg 320w, https://cdn-shots.example/full/s1_1920.jpg 1920w"
          src="https://cdn-shots.example/1s/s1_320.jpg"
        />
      </a>
      <img data-full="https://cdn-shots.example/big/s2_full.webp" src="https://cdn-shots.example/thumb/s2_t.jpg" />
    </body></html>
    """
    imgs = ap_svc.parse_gallery_preview_images(
        gallery_html,
        "https://gallery-vault.example/torrents/details/9001",
        cover_hint="cdn-cover.example/",
        shot_hint="cdn-shots.example/",
    )
    assert imgs[0] == {
        "url": "https://cdn-cover.example/full/cover_hires.jpg",
        "role": "cover",
    }
    assert imgs[1] == {
        "url": "https://cdn-shots.example/full/s1_1920.jpg",
        "role": "shot",
    }
    assert imgs[2] == {
        "url": "https://cdn-shots.example/big/s2_full.webp",
        "role": "shot",
    }

    bbcode_html = """
    <html><body>
      <div class="post_body">
        <a href="https://i99.img-host.example/big/2026/01/cover_full.jpg">
          <var class="postImg" title="https://i99.img-host.example/thumb/2026/01/cover_t.jpg"></var>
        </a>
        <a href="https://i99.img-host.example/orig/2026/01/shot1_orig.png">
          <img class="postImg" src="https://i99.img-host.example/thumb/2026/01/shot1_t.png" />
        </a>
      </div>
    </body></html>
    """
    bb_imgs = ap_svc.parse_bbcode_preview_images(bbcode_html, "https://forum-vault.example/forum/viewtopic.php?t=2002")
    assert bb_imgs == [
        {
            "url": "https://i99.img-host.example/big/2026/01/cover_full.jpg",
            "role": "cover",
        },
        {
            "url": "https://i99.img-host.example/orig/2026/01/shot1_orig.png",
            "role": "shot",
        },
    ]


@pytest.mark.asyncio
async def test_preview_routes_unauthenticated_stealth_404_and_cors_preflight():
    origin = f"https://media.{settings.DOMAIN}"
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        assert (await client.get("/api/vault/x/preview/any-token")).status_code == 404
        assert (await client.get("/api/vault/x/preview/img/any-token")).status_code == 404

        pre = await client.options(
            "/api/vault/x/preview/any-token",
            headers={"Origin": origin, "Access-Control-Request-Method": "GET"},
        )
        assert pre.status_code == 200
        assert pre.headers.get("access-control-allow-origin") == origin


@pytest.mark.asyncio
async def test_search_preview_token_not_cached_and_bounded_by_vault_exp(monkeypatch):
    raw_items = [
        {
            "guid": "pl-1",
            "title": "Synthetic.Studio.Release.2026.01.1080p",
            "categories": [{"id": 6000, "name": "XXX"}],
            "indexer": "ForumVault",
            "size": 2_000_000_000,
            "seeders": 42,
            "leechers": 3,
            "downloadUrl": "https://forum-vault.example/forum/dl.php?t=1001",
            "infoUrl": "https://forum-vault.example/forum/viewtopic.php?t=1001",
            "infoHash": "a" * 40,
        },
        {
            "guid": "xc-1",
            "title": "Synthetic.Club.Release.2026.02.1080p",
            "categories": [{"id": 6000, "name": "Adult"}],
            "indexer": "GalleryVault",
            "size": 1_800_000_000,
            "seeders": 30,
            "leechers": 2,
            "downloadUrl": "https://gallery-vault.example/torrents/download/2002",
            "infoUrl": "https://gallery-vault.example/torrents/details/2002",
            "posterUrl": "https://cdn-cover.example/p/c2002.jpg",
            "infoHash": "b" * 40,
        },
        {
            "guid": "tpb-1",
            "title": "Synthetic.Other.Release.2026.03.1080p",
            "categories": [{"id": 6000, "name": "XXX"}],
            "indexer": "PublicVaultFeed",
            "size": 1_500_000_000,
            "seeders": 15,
            "leechers": 1,
            "magnetUrl": "magnet:?xt=urn:btih:" + ("c" * 40),
            "infoUrl": "https://public-feed.example/description.php?id=3",
            "infoHash": "c" * 40,
        },
    ]

    monkeypatch.setattr(prowlarr_client, "_get_enabled_indexer_ids", AsyncMock(return_value=[]))
    monkeypatch.setattr(prowlarr_client, "_fetch_search_items", AsyncMock(return_value=raw_items))
    monkeypatch.setattr("backend.app.routers.search.query_library_fts", AsyncMock(return_value=[]))

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        assert (
            await client.post(
                "/api/auth/login",
                json={
                    "username": settings.ADMIN_USERNAME,
                    "password": settings.ADMIN_PASSWORD,
                },
            )
        ).status_code == 200

        # Vault locked -> 404 on Category=Adult, no adult rows leaked in All
        locked_all = await client.post("/api/search", json={"query": "Synthetic", "category": "All"})
        assert locked_all.status_code == 200
        assert locked_all.json()["results"] == []

        # Unlock vault
        unlock = await client.post("/api/vault/unlock", json={"pin": settings.VAULT_PIN})
        assert unlock.status_code == 200
        # httpx >= 0.29 preserves RFC 6265 quotes emitted by SimpleCookie around base64 '=' padding.
        unlocked_cookie = (client.cookies.get(settings.COOKIE_NAME) or "").strip('"')
        from backend.app.security import decode_session_token

        session_payload = decode_session_token(unlocked_cookie)
        assert session_payload is not None
        vault_exp = int(session_payload["vault_exp"])

        res = await client.post("/api/search", json={"query": "Synthetic", "category": "Adult"})
        assert res.status_code == 200
        body = res.json()
        assert len(body["results"]) == 3

        by_idx = {r["indexer"]: r for r in body["results"]}
        assert by_idx["ForumVault"]["preview_token"]
        assert by_idx["GalleryVault"]["preview_token"]
        assert by_idx["PublicVaultFeed"]["preview_token"] is None

        # Raw URLs must never appear in serialized API response
        for r in body["results"]:
            assert "info_url" not in r
            assert "poster_url" not in r
            assert "infoUrl" not in r
            assert "posterUrl" not in r

        # Preview token exp must not outlive session vault_exp
        pl_tok_data = verify_preview_token(by_idx["ForumVault"]["preview_token"], expected_kind="adult-preview")
        assert pl_tok_data is not None
        assert int(pl_tok_data["exp"]) <= vault_exp

        # Shared 60s search_cache entry dicts must NOT contain minted preview_token
        for _k, entry in list(getattr(search_cache, "_entries", {}).items()):
            items_cached = entry.value[0] if hasattr(entry, "value") else []
            for cached_dict in items_cached:
                assert "preview_token" not in cached_dict


@pytest.mark.asyncio
async def test_preview_client_refuses_cookies_omits_referer_and_disallows_prowlarr(
    monkeypatch,
):
    seen_headers: list[dict] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen_headers.append(dict(request.headers))
        return httpx.Response(
            200,
            headers={"Set-Cookie": "secret_tracker_sid=abc123; Path=/; HttpOnly"},
            text="<html><body><var class='postImg' title='https://i1.img-host.example/big/2026/a.jpg'></var></body></html>",
        )

    from backend.app.services import http_clients as hc

    mocked_client = hc._build_preview_client(transport=httpx.MockTransport(handler))
    monkeypatch.setattr(ap_svc, "get_preview_client", lambda: mocked_client)

    called_kwargs: list[dict] = []

    async def fake_validate(url: str, *, allow_prowlarr: bool = True):
        called_kwargs.append({"url": url, "allow_prowlarr": allow_prowlarr})
        return True, ""

    monkeypatch.setattr(ap_svc, "validate_download_url", fake_validate)

    try:
        res1 = await ap_svc.resolve_preview_images(
            indexer="ForumVault",
            info_url="https://forum-vault.example/forum/viewtopic.php?t=1",
            session_key="alice",
        )
        assert len(res1) == 1
        ap_svc._list_cache.clear()
        await ap_svc.resolve_preview_images(
            indexer="ForumVault",
            info_url="https://forum-vault.example/forum/viewtopic.php?t=2",
            session_key="alice",
        )
    finally:
        await mocked_client.aclose()

    assert len(seen_headers) == 2
    for hdrs in seen_headers:
        low_keys = {k.lower() for k in hdrs}
        assert "cookie" not in low_keys
        assert "referer" not in low_keys

    assert called_kwargs and all(c["allow_prowlarr"] is False for c in called_kwargs)


def test_sentry_scrubs_preview_host_breadcrumbs():
    event = {
        "request": {
            "url": "https://media.example.com/api/search",
            "data": {"query": "Dune", "category": "Movies"},
        },
        "breadcrumbs": {
            "values": [
                {
                    "category": "httplib",
                    "data": {
                        "url": "https://forum-vault.example/forum/viewtopic.php?t=5",
                        "method": "GET",
                    },
                },
                {
                    "category": "httplib",
                    "data": {"url": "https://gallery-vault.example/torrents/details/7"},
                },
                {
                    "category": "httplib",
                    "data": {"url": "https://i99.img-host.example/big/2026/a.jpg"},
                },
                {
                    "category": "httplib",
                    "data": {"url": "https://cdn-cover.example/p/b.jpg"},
                },
                {
                    "category": "httplib",
                    "data": {"url": "https://cdn-shots.example/1s/c.jpg"},
                },
                {
                    "category": "httplib",
                    "data": {"url": "https://api.themoviedb.org/3/movie/1"},
                },
            ]
        },
    }
    scrubbed = scrub_sentry_event(event)
    assert scrubbed is not None
    urls = [c["data"]["url"] for c in scrubbed["breadcrumbs"]["values"]]
    assert urls == ["https://api.themoviedb.org/3/movie/1"]


@pytest.mark.asyncio
async def test_token_kind_separation_vault_404_ssrf_and_image_validation(monkeypatch):
    valid_jpeg = _make_image_bytes("jpeg", 5120)
    valid_png = _make_image_bytes("png", 5120)
    valid_webp = _make_image_bytes("webp", 5120)

    def _dns_public(host, port, type=0):
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", port or 443))]

    def _dns_private(host, port, type=0):
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", port or 443))]

    monkeypatch.setattr("backend.app.services.url_safety.socket.getaddrinfo", _dns_public)

    from backend.app.services import http_clients as hc

    responses = {}

    def handler(request: httpx.Request) -> httpx.Response:
        entry = responses.get(str(request.url))
        if callable(entry):
            return entry()
        return entry or httpx.Response(404)

    mocked_client = hc._build_preview_client(transport=httpx.MockTransport(handler))
    monkeypatch.setattr(ap_svc, "get_preview_client", lambda: mocked_client)

    page_url = "https://forum-vault.example/forum/viewtopic.php?t=777"
    responses[page_url] = httpx.Response(
        200,
        text=(
            "<div class='post_body'>"
            "<var class='postImg' title='https://i1.img-host.example/big/2026/j.jpg'></var>"
            "<var class='postImg' title='https://i1.img-host.example/thumb/2026/p.png'></var>"
            "<var class='postImg' title='https://i1.img-host.example/thumb/2026/w.webp'></var>"
            "<var class='postImg' title='https://i1.img-host.example/thumb/2026/bad.html'></var>"
            "<var class='postImg' title='https://i1.img-host.example/thumb/2026/tiny.jpg'></var>"
            "</div>"
        ),
    )
    responses["https://i1.img-host.example/big/2026/j.jpg"] = httpx.Response(
        200,
        headers={"Content-Type": "text/plain"},
        content=valid_jpeg,
    )
    responses["https://i1.img-host.example/thumb/2026/p.png"] = httpx.Response(200, content=valid_png)
    responses["https://i1.img-host.example/thumb/2026/w.webp"] = httpx.Response(200, content=valid_webp)
    responses["https://i1.img-host.example/thumb/2026/bad.html"] = httpx.Response(
        200, content=(b"<html>not an image</html>" * 300)
    )
    responses["https://i1.img-host.example/thumb/2026/tiny.jpg"] = httpx.Response(
        200, content=_make_image_bytes("jpeg", 512)
    )

    # Token separation unit checks
    prev_tok = create_preview_token(
        {"indexer": "ForumVault", "info_url": page_url, "sub": settings.ADMIN_USERNAME},
        vault_exp=int(time.time()) + 600,
    )
    stream_tok = create_stream_token({"item_id": "radarr:1", "title": "Movie", "is_adult": False})
    assert verify_stream_token(prev_tok) is None
    assert verify_preview_token(stream_tok) is None

    try:
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            assert (
                await client.post(
                    "/api/auth/login",
                    json={
                        "username": settings.ADMIN_USERNAME,
                        "password": settings.ADMIN_PASSWORD,
                    },
                )
            ).status_code == 200

            # Locked vault -> 404 on both preview routes
            assert (await client.get(f"/api/vault/x/preview/{prev_tok}")).status_code == 404
            assert (await client.get(f"/api/vault/x/preview/img/{prev_tok}")).status_code == 404

            # Cross-use: preview token rejected on stream route
            assert (await client.get(f"/api/stream/file/{prev_tok}")).status_code == 401

            # Unlock vault
            assert (await client.post("/api/vault/unlock", json={"pin": settings.VAULT_PIN})).status_code == 200

            # Stream token rejected on preview route, tampered/expired/wrong-sub rejected -> 404
            assert (await client.get(f"/api/vault/x/preview/{stream_tok}")).status_code == 404
            assert (await client.get(f"/api/vault/x/preview/{prev_tok}tampered")).status_code == 404
            assert (await client.get(f"/api/vault/x/preview/img/{prev_tok}")).status_code == 404

            expired_tok = create_preview_token(
                {
                    "indexer": "ForumVault",
                    "info_url": page_url,
                    "sub": settings.ADMIN_USERNAME,
                },
                vault_exp=int(time.time()) - 10,
            )
            assert (await client.get(f"/api/vault/x/preview/{expired_tok}")).status_code == 404

            other_sub_tok = create_preview_token(
                {"indexer": "ForumVault", "info_url": page_url, "sub": "someone_else"},
                vault_exp=int(time.time()) + 600,
            )
            assert (await client.get(f"/api/vault/x/preview/{other_sub_tok}")).status_code == 404

            # Valid preview fetch
            res = await client.get(f"/api/vault/x/preview/{prev_tok}")
            assert res.status_code == 200
            assert res.headers.get("cache-control") == "no-store, private"
            assert res.headers.get("x-content-type-options") == "nosniff"
            data = res.json()
            assert data["source"] == "ForumVault"
            assert len(data["images"]) == 5

            # JPEG with lied upstream Content-Type -> magic-sniffed image/jpeg + privacy headers
            img0 = await client.get(f"/api/vault/x/preview/img/{data['images'][0]['id']}")
            assert img0.status_code == 200
            assert img0.headers.get("content-type", "").startswith("image/jpeg")
            assert img0.headers.get("cache-control") == "no-store, private"
            assert img0.headers.get("x-content-type-options") == "nosniff"
            assert img0.headers.get("referrer-policy") == "no-referrer"
            assert img0.headers.get("content-disposition") == "inline"

            img1 = await client.get(f"/api/vault/x/preview/img/{data['images'][1]['id']}")
            assert img1.status_code == 200 and img1.headers.get("content-type", "").startswith("image/png")

            img2 = await client.get(f"/api/vault/x/preview/img/{data['images'][2]['id']}")
            assert img2.status_code == 200 and img2.headers.get("content-type", "").startswith("image/webp")

            # Non-image bytes -> 415; < 4 KB image -> 422
            assert (await client.get(f"/api/vault/x/preview/img/{data['images'][3]['id']}")).status_code == 415
            assert (await client.get(f"/api/vault/x/preview/img/{data['images'][4]['id']}")).status_code == 422

            # Oversized > 2 MB -> 413 (streamed with NO Content-Length header)
            huge_url = "https://i1.img-host.example/big/2026/huge.jpg"
            responses[huge_url] = httpx.Response(
                200,
                content=b"\xff\xd8\xff\xe0" + (b"x" * ((2 * 1024 * 1024) + 128)),
            )
            huge_tok = create_preview_token(
                {
                    "indexer": "ForumVault",
                    "url": huge_url,
                    "sub": settings.ADMIN_USERNAME,
                },
                vault_exp=int(time.time()) + 600,
                kind="adult-preview-img",
            )
            assert (await client.get(f"/api/vault/x/preview/img/{huge_tok}")).status_code == 413

            # Off-allowlist host -> 404
            off_page = create_preview_token(
                {
                    "indexer": "ForumVault",
                    "info_url": "https://evil.example/topic",
                    "sub": settings.ADMIN_USERNAME,
                },
                vault_exp=int(time.time()) + 600,
            )
            assert (await client.get(f"/api/vault/x/preview/{off_page}")).status_code == 404

            off_img = create_preview_token(
                {
                    "indexer": "ForumVault",
                    "url": "https://evil.example/pic.jpg",
                    "sub": settings.ADMIN_USERNAME,
                },
                vault_exp=int(time.time()) + 600,
                kind="adult-preview-img",
            )
            assert (await client.get(f"/api/vault/x/preview/img/{off_img}")).status_code == 404

            # Redirect to loopback 127.0.0.1 -> blocked (404)
            redir_page = "https://forum-vault.example/forum/viewtopic.php?t=888"
            responses[redir_page] = httpx.Response(302, headers={"Location": "http://127.0.0.1/admin"})
            redir_tok = create_preview_token(
                {
                    "indexer": "ForumVault",
                    "info_url": redir_page,
                    "sub": settings.ADMIN_USERNAME,
                },
                vault_exp=int(time.time()) + 600,
            )
            assert (await client.get(f"/api/vault/x/preview/{redir_tok}")).status_code == 404

            # Private DNS resolution rejected (404)
            monkeypatch.setattr("backend.app.services.url_safety.socket.getaddrinfo", _dns_private)
            dns_page = "https://forum-vault.example/forum/viewtopic.php?t=999"
            responses[dns_page] = httpx.Response(200, text="<html></html>")
            dns_tok = create_preview_token(
                {
                    "indexer": "ForumVault",
                    "info_url": dns_page,
                    "sub": settings.ADMIN_USERNAME,
                },
                vault_exp=int(time.time()) + 600,
            )
            assert (await client.get(f"/api/vault/x/preview/{dns_tok}")).status_code == 404
    finally:
        await mocked_client.aclose()


@pytest.mark.asyncio
async def test_preview_rate_limit_429_and_no_sensitive_logs(monkeypatch, caplog):
    from backend.app.services import http_clients as hc

    monkeypatch.setattr(
        "backend.app.services.url_safety.socket.getaddrinfo",
        lambda host, port, type=0: [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", port or 443))],
    )

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            text="<div class='post_body'><var class='postImg' title='https://i1.img-host.example/big/2026/a.jpg'></var></div>",
        )

    mocked_client = hc._build_preview_client(transport=httpx.MockTransport(handler))
    monkeypatch.setattr(ap_svc, "get_preview_client", lambda: mocked_client)

    vault_exp = int(time.time()) + 600
    tokens = [
        create_preview_token(
            {
                "indexer": "ForumVault",
                "info_url": f"https://forum-vault.example/forum/viewtopic.php?t=secret777{i}",
                "sub": settings.ADMIN_USERNAME,
            },
            vault_exp=vault_exp,
        )
        for i in range(31)
    ]

    try:
        with caplog.at_level(logging.INFO, logger="muuvies.adult_preview"):
            async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
                assert (
                    await client.post(
                        "/api/auth/login",
                        json={
                            "username": settings.ADMIN_USERNAME,
                            "password": settings.ADMIN_PASSWORD,
                        },
                    )
                ).status_code == 200
                assert (await client.post("/api/vault/unlock", json={"pin": settings.VAULT_PIN})).status_code == 200

                # Re-opening an already-cached preview must not consume the rate-limit budget
                for _ in range(3):
                    assert (await client.get(f"/api/vault/x/preview/{tokens[0]}")).status_code == 200

                for tok in tokens[1:30]:
                    assert (await client.get(f"/api/vault/x/preview/{tok}")).status_code == 200
                assert (await client.get(f"/api/vault/x/preview/{tokens[30]}")).status_code == 429
    finally:
        await mocked_client.aclose()

    joined_logs = "\n".join(rec.getMessage() for rec in caplog.records)
    assert "Adult preview resolved" in joined_logs
    assert "forum-vault.example" not in joined_logs
    assert "secret777" not in joined_logs
    assert "img-host.example" not in joined_logs


@pytest.mark.asyncio
async def test_adult_grab_skips_cross_seed_and_blocks_whisparr_route(monkeypatch):
    monkeypatch.setattr(
        grab_router.qb_client,
        "add_torrent_with_status",
        AsyncMock(return_value=(True, None, 200)),
    )
    cs_mock = AsyncMock(return_value=True)
    monkeypatch.setattr(grab_router.cross_seed_client, "trigger_search", cs_mock)

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        assert (
            await client.post(
                "/api/auth/login",
                json={
                    "username": settings.ADMIN_USERNAME,
                    "password": settings.ADMIN_PASSWORD,
                },
            )
        ).status_code == 200

        # Locked vault -> /api/grab/arr on adult returns 404 stealth
        locked_arr = await client.post(
            "/api/grab/arr",
            json={
                "title": "Synthetic.Studio.Release.2026.1080p",
                "magnet_url": "magnet:?xt=urn:btih:" + ("d" * 40),
                "category": "Adult",
                "indexer": "ForumVault",
                "size": 1024,
            },
        )
        assert locked_arr.status_code == 404

        assert (await client.post("/api/vault/unlock", json={"pin": settings.VAULT_PIN})).status_code == 200

        # Unlocked vault -> /api/grab/arr on adult is rejected (400; qBittorrent-only)
        adult_arr = await client.post(
            "/api/grab/arr",
            json={
                "title": "Synthetic.Studio.Release.2026.1080p",
                "magnet_url": "magnet:?xt=urn:btih:" + ("d" * 40),
                "category": "Adult",
                "indexer": "ForumVault",
                "size": 1024,
            },
        )
        assert adult_arr.status_code == 400

        # 1. Adult grab skips cross-seed
        adult_res = await client.post(
            "/api/grab/quick",
            json={
                "title": "Synthetic.Studio.Release.2026.1080p",
                "magnet_url": "magnet:?xt=urn:btih:" + ("d" * 40),
                "info_hash": "d" * 40,
                "category": "Adult",
                "indexer": "ForumVault",
                "size": 1024,
            },
        )
        assert adult_res.status_code == 200
        cs_mock.assert_not_awaited()

        # 2. Normal movie grab still triggers cross-seed
        movie_res = await client.post(
            "/api/grab/quick",
            json={
                "title": "Synthetic.Movie.2026.1080p.WEB-DL",
                "magnet_url": "magnet:?xt=urn:btih:" + ("e" * 40),
                "info_hash": "e" * 40,
                "category": "Movies",
                "indexer": "MockMovies",
                "size": 1024,
            },
        )
        assert movie_res.status_code == 200
        cs_mock.assert_awaited_once_with(info_hash="e" * 40)


def test_parser_fallback_on_disallowed_attr_and_preserves_upgraded_cover_role(
    monkeypatch,
):
    """Fallback to allowlisted src when data-full is disallowed, and preserve cover role after link upgrade."""
    monkeypatch.setattr(settings, "ADULT_PREVIEW_SOURCES_JSON", _TEST_PREVIEW_SOURCES)
    monkeypatch.setattr(settings, "ADULT_PREVIEW_IMAGE_HOSTS", _TEST_IMAGE_HOSTS)
    monkeypatch.setattr(settings, "ADULT_PREVIEW_IMAGE_SUBDOMAIN_HOSTS", _TEST_IMAGE_SUBDOMAIN_HOSTS)
    ap_svc.clear_preview_caches()

    bb_html = (
        '<div class="post_body">'
        '<img data-full="https://evil-outside.example/full.jpg" src="https://cdn-shots.example/1s/s1.jpg">'
        "</div>"
    )
    bb_res = ap_svc.parse_bbcode_preview_images(bb_html, "https://forum-vault.example/thread-1.html")
    assert [img["url"] for img in bb_res] == ["https://cdn-shots.example/1s/s1.jpg"]

    shot_tags = "".join(f'<img src="https://cdn-shots.example/1s/s{i}.jpg">' for i in range(1, 6))
    gal_html = (
        f"<div>{shot_tags}"
        '<a href="https://cdn-cover.example/full/c01.jpg">'
        '<img data-full="https://evil-outside.example/bad.jpg" src="https://cdn-cover.example/p/c01.jpg">'
        "</a></div>"
    )
    gal_res = ap_svc.parse_gallery_preview_images(
        gal_html,
        "https://gallery-vault.example/item/1",
        cover_hint="cdn-cover.example/p/",
        shot_hint="cdn-shots.example/1s/",
    )
    assert gal_res[0] == {
        "url": "https://cdn-cover.example/full/c01.jpg",
        "role": "cover",
    }
    assert len(gal_res) == 5


def test_viewer_host_allowlist_fail_closed_subdomain_and_privacy_scrub(monkeypatch):
    # Both unset -> fail closed
    assert ap_svc.is_allowed_viewer_url("https://viewer-exact.example/img-1.html") is False
    assert ap_svc.is_allowed_viewer_url("https://img.trafficimage.club/image/DgFpB") is False

    monkeypatch.setattr(settings, "ADULT_PREVIEW_VIEWER_HOSTS", "viewer-exact.example")
    monkeypatch.setattr(settings, "ADULT_PREVIEW_VIEWER_SUBDOMAIN_HOSTS", "trafficimage.club")

    assert ap_svc.is_allowed_viewer_url("https://viewer-exact.example/img-1.html") is True
    assert ap_svc.is_allowed_viewer_url("https://sub.viewer-exact.example/img-1.html") is False
    assert ap_svc.is_allowed_viewer_url("https://trafficimage.club/image/HymDPV") is True
    assert ap_svc.is_allowed_viewer_url("https://img.trafficimage.club/image/DgFpB") is True
    assert ap_svc.is_allowed_viewer_url("https://eviltrafficimage.club/image/DgFpB") is False

    privacy_hosts = ap_svc.get_preview_privacy_hosts()
    assert "viewer-exact.example" in privacy_hosts
    assert "trafficimage.club" in privacy_hosts

    event = {
        "request": {
            "url": "https://media.example.com/api/search",
            "data": {"query": "Dune", "category": "Movies"},
        },
        "breadcrumbs": {
            "values": [
                {
                    "category": "httplib",
                    "data": {"url": "https://viewer-exact.example/img-1.html"},
                },
                {
                    "category": "httplib",
                    "data": {"url": "https://img.trafficimage.club/image/DgFpB"},
                },
                {
                    "category": "httplib",
                    "data": {"url": "https://api.themoviedb.org/3/movie/1"},
                },
            ]
        },
    }
    scrubbed = scrub_sentry_event(event)
    assert scrubbed is not None
    assert [c["data"]["url"] for c in scrubbed["breadcrumbs"]["values"]] == ["https://api.themoviedb.org/3/movie/1"]


@pytest.mark.asyncio
async def test_viewer_page_resolution_og_img_fallback_ssrf_cache_and_cap(monkeypatch):
    monkeypatch.setattr(settings, "ADULT_PREVIEW_VIEWER_HOSTS", "viewer-exact.example")
    monkeypatch.setattr(settings, "ADULT_PREVIEW_VIEWER_SUBDOMAIN_HOSTS", "trafficimage.club")
    monkeypatch.setattr(
        "backend.app.services.url_safety.socket.getaddrinfo",
        lambda host, port, type=0: [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", port or 443))],
    )

    from backend.app.services import http_clients as hc

    fetch_counts: dict[str, int] = {}
    responses: dict[str, httpx.Response] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        fetch_counts[url] = fetch_counts.get(url, 0) + 1
        return responses.get(url, httpx.Response(404))

    mocked_client = hc._build_preview_client(transport=httpx.MockTransport(handler))
    monkeypatch.setattr(ap_svc, "get_preview_client", lambda: mocked_client)

    # 1. Text-only links resolve via og:image + fallback to largest non-decorative <img>
    #    + subdomain match allowed + lookalike/non-allowlisted viewer host ignored
    #    + og:image on non-allowlisted image host rejected + redirect off-allowlist rejected
    page_url = "https://forum-vault.example/forum/viewtopic.php?t=5001"
    responses[page_url] = httpx.Response(
        200,
        text=(
            "<div class='post_body'>"
            "Screens:\n"
            "https://viewer-exact.example/img-og1.html\n"
            "https://img.trafficimage.club/image/DgFpB\n"
            "https://eviltrafficimage.club/image/BadLookalike\n"
            "https://unlisted-viewer.example/image/Ignored\n"
            "<a href='https://trafficimage.club/image/BadOgHost'>bad og</a>"
            "<a href='https://viewer-exact.example/img-redir-off.html'>redir off</a>"
            "<a href='https://viewer-exact.example/img-redir-ok.html'>redir ok</a>"
            "</div>"
        ),
    )
    # og:image on allowlisted image host
    responses["https://viewer-exact.example/img-og1.html"] = httpx.Response(
        200,
        text=(
            "<html><head>"
            "<meta property='og:image' content='https://i1.img-host.example/big/og1.jpg' />"
            "</head><body></body></html>"
        ),
    )
    # No og:image -> fallback to largest non-decorative <img>
    responses["https://img.trafficimage.club/image/DgFpB"] = httpx.Response(
        200,
        text=(
            "<html><body>"
            "<img src='https://cdn-shots.example/icons/star.png' width='24' height='24' />"
            "<img src='https://cdn-shots.example/logo.png' width='200' height='60' />"
            "<img src='https://cdn-shots.example/thumb/small.jpg' width='160' height='120' />"
            "<img src='https://cdn-shots.example/full/large.jpg' width='1920' height='1080' />"
            "</body></html>"
        ),
    )
    # og:image on non-allowlisted image host -> rejected
    responses["https://trafficimage.club/image/BadOgHost"] = httpx.Response(
        200,
        text=(
            "<html><head>"
            "<meta property='og:image' content='https://evil-cdn.example/bad.jpg' />"
            "</head><body>"
            "<img src='https://cdn-shots.example/full/should_not_bypass.jpg' width='1920' height='1080' />"
            "</body></html>"
        ),
    )
    # Redirect off viewer allowlist -> rejected
    responses["https://viewer-exact.example/img-redir-off.html"] = httpx.Response(
        302,
        headers={"Location": "https://evil-outside.example/img.html"},
    )
    # Redirect within viewer allowlist -> allowed
    responses["https://viewer-exact.example/img-redir-ok.html"] = httpx.Response(
        302,
        headers={"Location": "https://img.trafficimage.club/image/FinalHop"},
    )
    responses["https://img.trafficimage.club/image/FinalHop"] = httpx.Response(
        200,
        text=(
            "<html><head><meta property='og:image' "
            "content='https://i2.img-host.example/big/redir_ok.jpg' /></head></html>"
        ),
    )

    try:
        imgs = await ap_svc.resolve_preview_images(
            indexer="ForumVault",
            info_url=page_url,
            session_key="viewer-sess",
        )
        assert imgs == [
            {"url": "https://i1.img-host.example/big/og1.jpg", "role": "cover"},
            {"url": "https://cdn-shots.example/full/large.jpg", "role": "shot"},
            {"url": "https://i2.img-host.example/big/redir_ok.jpg", "role": "shot"},
        ]
        # Disallowed hosts were never fetched
        assert "https://eviltrafficimage.club/image/BadLookalike" not in fetch_counts
        assert "https://unlisted-viewer.example/image/Ignored" not in fetch_counts
        assert "https://evil-outside.example/img.html" not in fetch_counts

        # In-memory viewer cache: a second page linking the same viewer URL does not re-fetch it
        page_url_2 = "https://forum-vault.example/forum/viewtopic.php?t=5002"
        responses[page_url_2] = httpx.Response(
            200,
            text="<div class='post_body'>https://viewer-exact.example/img-og1.html</div>",
        )
        imgs2 = await ap_svc.resolve_preview_images(
            indexer="ForumVault",
            info_url=page_url_2,
            session_key="viewer-sess",
        )
        assert imgs2 == [{"url": "https://i1.img-host.example/big/og1.jpg", "role": "cover"}]
        assert fetch_counts["https://viewer-exact.example/img-og1.html"] == 1

        # Cap at MAX_PREVIEW_IMAGES (5): 7 distinct viewer links -> only 5 fetched & returned
        cap_page = "https://forum-vault.example/forum/viewtopic.php?t=5003"
        cap_links = [f"https://viewer-exact.example/cap-{i}.html" for i in range(1, 8)]
        responses[cap_page] = httpx.Response(
            200,
            text="<div class='post_body'>" + "\n".join(cap_links) + "</div>",
        )
        for i, v_url in enumerate(cap_links, start=1):
            responses[v_url] = httpx.Response(
                200,
                text=(
                    "<html><head><meta property='og:image' "
                    f"content='https://i1.img-host.example/big/cap{i}.jpg' /></head></html>"
                ),
            )

        cap_imgs = await ap_svc.resolve_preview_images(
            indexer="ForumVault",
            info_url=cap_page,
            session_key="viewer-sess",
        )
        assert len(cap_imgs) == 5
        assert [x["role"] for x in cap_imgs] == [
            "cover",
            "shot",
            "shot",
            "shot",
            "shot",
        ]
        assert "https://viewer-exact.example/cap-6.html" not in fetch_counts
        assert "https://viewer-exact.example/cap-7.html" not in fetch_counts
    finally:
        await mocked_client.aclose()


def test_coderabbit_fixes_non_finite_dims_logo_og_fallback_and_href_cover_hint():
    assert ap_svc._parse_html_dim("inf") == 0
    assert ap_svc._parse_html_dim("nan") == 0
    assert ap_svc._max_srcset_width("https://cdn-shots.example/a.jpg infw, https://cdn-shots.example/b.jpg 640w") == 640

    # Allowlisted logo og:image should be skipped so largest real <img> fallback wins.
    logo_og_html = """
    <html>
      <head><meta property="og:image" content="https://cdn-shots.example/assets/logo.png" /></head>
      <body><img src="https://cdn-shots.example/full/real_shot.jpg" width="1280" height="720" /></body>
    </html>
    """
    assert ap_svc.parse_viewer_page_image(logo_og_html, "https://viewer-exact.example/v1") == (
        "https://cdn-shots.example/full/real_shot.jpg"
    )

    # Enclosing href matching cover_hint keeps cover role even when data-full wins.
    shot_tags = "".join(f'<img src="https://cdn-shots.example/1s/s{i}.jpg">' for i in range(1, 6))
    href_cover_html = (
        f"<div>{shot_tags}"
        '<a href="https://cdn-cover.example/p/c01.jpg">'
        '<img data-full="https://cdn-shots.example/big/c01_full.jpg" src="https://cdn-shots.example/thumb/c01.jpg">'
        "</a></div>"
    )
    res = ap_svc.parse_gallery_preview_images(
        href_cover_html,
        "https://gallery-vault.example/item/2",
        cover_hint="cdn-cover.example/p/",
        shot_hint="cdn-shots.example/1s/",
    )
    assert len(res) == 5
    assert res[0]["role"] == "cover"
    assert res[0]["url"] in (
        "https://cdn-cover.example/p/c01.jpg",
        "https://cdn-shots.example/big/c01_full.jpg",
    )


@pytest.mark.asyncio
async def test_verify_connected_peer_blocks_dns_rebound_internal_ip(monkeypatch):
    import httpcore

    from backend.app.services import http_clients as hc

    class _FakeStream(httpcore.AsyncNetworkStream):
        def __init__(self, ip: str):
            self._ip = ip
            self.wrote = False
            self.closed = False

        async def read(self, max_bytes: int, timeout=None) -> bytes:
            return b""

        async def write(self, buffer: bytes, timeout=None) -> None:
            self.wrote = True

        async def aclose(self) -> None:
            self.closed = True

        def get_extra_info(self, info: str):
            return (self._ip, 443) if info == "server_addr" else None

    priv_stream = _FakeStream("127.0.0.1")
    pub_stream = _FakeStream("93.184.216.34")

    class _FakeBackend(httpcore.AsyncNetworkBackend):
        def __init__(self, stream):
            self._stream = stream

        async def connect_tcp(self, host, port, timeout=None, local_address=None, socket_options=None):
            return self._stream

        async def connect_unix_socket(self, path, timeout=None, socket_options=None):
            raise AssertionError("unix socket not expected")

        async def sleep(self, seconds: float):
            return None

    # Transport-level check closes private peer stream before any request bytes are written
    monkeypatch.setattr(
        "backend.app.services.url_safety.socket.getaddrinfo",
        lambda host, port, type=0: [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", port or 443))],
    )
    monkeypatch.setattr(settings, "ADULT_PREVIEW_VIEWER_HOSTS", "viewer-exact.example")
    transport = httpx.AsyncHTTPTransport(http2=False, trust_env=False)
    transport._pool._network_backend = hc._SSRFSafeNetworkBackend(_FakeBackend(priv_stream))
    client = hc._build_preview_client(transport=transport)
    monkeypatch.setattr(ap_svc, "get_preview_client", lambda: client)

    try:
        with pytest.raises(ap_svc.PreviewBlockedError):
            await ap_svc._fetch_bounded_with_url(
                "http://viewer-exact.example/img.html",
                host_validator=ap_svc.is_allowed_viewer_url,
                max_bytes=ap_svc.MAX_PREVIEW_PAGE_BYTES,
                timeout_seconds=ap_svc.PAGE_TIMEOUT_SECONDS,
                accept_header="text/html",
                session_key="rebind-test",
            )
        assert priv_stream.closed is True
        assert priv_stream.wrote is False
    finally:
        await client.aclose()

    # Public peer stream passes transport check
    safe_backend = hc._SSRFSafeNetworkBackend(_FakeBackend(pub_stream))
    assert (await safe_backend.connect_tcp("viewer-exact.example", 443)) is pub_stream

    # Response-level helper also remains covered
    with pytest.raises(ap_svc.PreviewBlockedError):
        ap_svc._verify_connected_peer(httpx.Response(200, extensions={"network_stream": priv_stream}))
    ap_svc._verify_connected_peer(httpx.Response(200, extensions={"network_stream": pub_stream}))


@pytest.mark.asyncio
async def test_fetch_bounded_enforces_overall_asyncio_deadline(monkeypatch):
    import asyncio

    from backend.app.services import http_clients as hc

    monkeypatch.setattr(settings, "ADULT_PREVIEW_VIEWER_HOSTS", "viewer-exact.example")
    monkeypatch.setattr(
        "backend.app.services.url_safety.socket.getaddrinfo",
        lambda host, port, type=0: [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", port or 443))],
    )

    cancelled = False

    class _StalledTransport(httpx.AsyncBaseTransport):
        async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
            nonlocal cancelled
            try:
                await asyncio.sleep(10.0)
            except asyncio.CancelledError:
                cancelled = True
                raise
            return httpx.Response(200, content=b"never")

    client = hc._build_preview_client(transport=_StalledTransport())
    monkeypatch.setattr(ap_svc, "get_preview_client", lambda: client)

    try:
        with pytest.raises(ap_svc.PreviewUpstreamError, match="timed out"):
            await ap_svc._fetch_bounded_with_url(
                "https://viewer-exact.example/stalled.html",
                host_validator=ap_svc.is_allowed_viewer_url,
                max_bytes=ap_svc.MAX_PREVIEW_PAGE_BYTES,
                timeout_seconds=0.05,
                accept_header="text/html",
                session_key="deadline-test",
            )
        assert cancelled is True
    finally:
        await client.aclose()


def test_auto_public_images_allows_public_hosts_and_blocks_internal_hosts(monkeypatch):
    # Default False: unconfigured public hosts are rejected
    monkeypatch.setattr(settings, "ADULT_PREVIEW_AUTO_PUBLIC_IMAGES", False)
    assert ap_svc.is_allowed_image_url("https://cdn.brand-new-host.org/img/a.jpg") is False
    assert ap_svc.is_allowed_viewer_url("https://viewer-new.org/i/123") is False

    # Enabled True: public multi-label domains work without .env allowlist entries
    monkeypatch.setattr(settings, "ADULT_PREVIEW_AUTO_PUBLIC_IMAGES", True)
    assert ap_svc.is_allowed_image_url("https://cdn.brand-new-host.org/img/a.jpg") is True
    assert ap_svc.is_allowed_viewer_url("https://viewer-new.org/i/123") is True

    # Non-public / SSRF-risk host patterns remain blocked even with auto mode on
    for bad in (
        "http://localhost/a.jpg",
        "https://sub.localhost/a.jpg",
        "http://127.0.0.1/a.jpg",
        "http://169.254.169.254/latest/meta-data",
        "https://metadata.internal/a.jpg",
        "https://nas.local/a.jpg",
        "https://intranet/a.jpg",
        "https://user:pass@cdn.brand-new-host.org/a.jpg",
        "ftp://cdn.brand-new-host.org/a.jpg",
    ):
        assert ap_svc.is_allowed_image_url(bad) is False, f"Expected image blocked: {bad}"
        assert ap_svc.is_allowed_viewer_url(bad) is False, f"Expected viewer blocked: {bad}"

    # Tracker source hosts from ADULT_PREVIEW_SOURCES_JSON are not treated as generic viewer pages
    assert ap_svc.is_allowed_viewer_url("https://forum-vault.example/forum/viewtopic.php?t=1") is False


@pytest.mark.asyncio
async def test_auto_public_images_resolves_unlisted_viewer_and_cdn_end_to_end(monkeypatch):
    from backend.app.services import http_clients as hc

    monkeypatch.setattr(settings, "ADULT_PREVIEW_AUTO_PUBLIC_IMAGES", True)
    monkeypatch.setattr(
        "backend.app.services.url_safety.socket.getaddrinfo",
        lambda host, port, type=0: [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", port or 443))],
    )

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.host == "forum-vault.example":
            return httpx.Response(
                200,
                text=(
                    "<div class='post_body'>"
                    "<var class='postImg' title='https://unlisted-thumb.org/t/1.jpg'></var>"
                    "<a href='https://unlisted-viewer.org/v/abc'>"
                    "<img src='https://unlisted-thumb.org/t/thumb_abc.jpg'>"
                    "</a></div>"
                ),
            )
        if request.url.host == "unlisted-viewer.org":
            return httpx.Response(
                200,
                text="<html><head><meta property='og:image' content='https://unlisted-cdn.org/full/abc.jpg'></head></html>",
            )
        return httpx.Response(404)

    mocked_client = hc._build_preview_client(transport=httpx.MockTransport(handler))
    monkeypatch.setattr(ap_svc, "get_preview_client", lambda: mocked_client)

    try:
        images = await ap_svc.resolve_preview_images(
            indexer="ForumVault",
            info_url="https://forum-vault.example/forum/viewtopic.php?t=999",
            session_key="auto-public-test",
        )
        urls = [img["url"] for img in images]
        assert "https://unlisted-thumb.org/t/1.jpg" in urls
        assert "https://unlisted-cdn.org/full/abc.jpg" in urls
    finally:
        await mocked_client.aclose()


@pytest.mark.asyncio
async def test_auto_trackers_resolves_unconfigured_bbcode_and_poster_fallback(monkeypatch):
    from backend.app.services import http_clients as hc

    monkeypatch.setattr(settings, "ADULT_PREVIEW_AUTO_PUBLIC_IMAGES", True)
    monkeypatch.setattr(settings, "ADULT_PREVIEW_AUTO_TRACKERS", True)
    monkeypatch.setattr(
        "backend.app.services.url_safety.socket.getaddrinfo",
        lambda host, port, type=0: [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", port or 443))],
    )

    # canonical_preview_indexer must remain strict so normal movie/TV indexers are never treated as adult.
    assert ap_svc.canonical_preview_indexer("1337x") is None
    assert ap_svc.is_allowed_page_url("https://unlisted-tracker.org/topic/1", "SomeUnlistedTracker") is True
    assert ap_svc.is_allowed_page_url("http://127.0.0.1/topic/1", "SomeUnlistedTracker") is False
    assert ap_svc.supports_poster_fallback("SomeUnlistedTracker") is True

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.host == "unlisted-tracker.org":
            if request.url.path == "/topic/hyphen":
                return httpx.Response(
                    200,
                    text="<div class='post-body'><var class='postimg' title='https://unlisted-cdn.org/p/1.jpg'></var></div>",
                )
            return httpx.Response(
                200,
                text="<div class='post_body'><var class='postImg' title='https://unlisted-cdn.org/p/1.jpg'></var></div>",
            )
        if request.url.host == "login-wall-tracker.org":
            return httpx.Response(200, text="<div class='post_body'>Log in to see images</div>")
        return httpx.Response(502)

    mocked_client = hc._build_preview_client(transport=httpx.MockTransport(handler))
    monkeypatch.setattr(ap_svc, "get_preview_client", lambda: mocked_client)

    try:
        imgs = await ap_svc.resolve_preview_images(
            indexer="SomeUnlistedTracker",
            info_url="https://unlisted-tracker.org/topic/1",
            session_key="auto-tracker-test",
        )
        assert [i["url"] for i in imgs] == ["https://unlisted-cdn.org/p/1.jpg"]

        # Private tracker whose info_url fails -> falls back to poster_url automatically
        fallback_imgs = await ap_svc.resolve_preview_images(
            indexer="PrivateAdultTracker",
            info_url="https://private-adult-tracker.org/details/42",
            poster_url="https://unlisted-cdn.org/poster/42.jpg",
            session_key="auto-tracker-test",
        )
        assert [i["url"] for i in fallback_imgs] == ["https://unlisted-cdn.org/poster/42.jpg"]

        # Lowercase post-body / postimg BBCode forms work for unconfigured trackers
        hyphen_imgs = await ap_svc.resolve_preview_images(
            indexer="HyphenBBCodeTracker",
            info_url="https://unlisted-tracker.org/topic/hyphen",
            session_key="auto-tracker-test",
        )
        assert [i["url"] for i in hyphen_imgs] == ["https://unlisted-cdn.org/p/1.jpg"]

        # Empty HTTP 200 login-wall BBCode page falls back to poster_url
        login_wall_imgs = await ap_svc.resolve_preview_images(
            indexer="LoginWallTracker",
            info_url="https://login-wall-tracker.org/topic/99",
            poster_url="https://unlisted-cdn.org/poster/99.jpg",
            session_key="auto-tracker-test",
        )
        assert [i["url"] for i in login_wall_imgs] == ["https://unlisted-cdn.org/poster/99.jpg"]

        # Same-origin navigation links on unconfigured tracker pages do not crowd out external viewers
        nav_html = (
            "".join(
                f"<a href='https://unlisted-tracker.org/nav/{i}'><img src='https://unlisted-tracker.org/icon/{i}.gif'></a>"
                for i in range(6)
            )
            + "<a href='https://external-viewer.org/v/77'><img src='https://external-viewer.org/t/77.jpg'></a>"
        )
        viewer_urls = ap_svc.extract_viewer_page_urls(nav_html, "https://unlisted-tracker.org/topic/1")
        assert viewer_urls == ["https://external-viewer.org/v/77"]
    finally:
        await mocked_client.aclose()
