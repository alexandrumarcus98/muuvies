"""Subtitle tracks for a stream token: list them, and serve each one as WebVTT."""

from __future__ import annotations

import logging
import re

from fastapi import HTTPException, Request, Response, status

from backend.app.routers._access import user_router
from backend.app.routers.stream import _require_stream_token
from backend.app.schemas import SubtitleListResponse
from backend.app.services import subtitles

logger = logging.getLogger("muuvies.subtitles")
# Needs a session as well as the stream token: only the logged-in player asks for subtitles.
router = user_router(prefix="/api/stream/subtitles", tags=["4K Theater Streaming"])

_TRACK_ID_RE = re.compile(r"\A[fe]\d{1,4}\Z")


@router.get("/{token}", response_model=SubtitleListResponse)
async def list_subtitles(token: str, request: Request):
    """Subtitle files next to the video plus embedded text tracks (extracted in the background)."""
    payload = await _require_stream_token(token, request)
    raw_path = str(payload.get("file_path") or "")
    if not raw_path:
        return {"tracks": [], "extracting": False}
    try:
        tracks = await subtitles.list_tracks(raw_path, downloading=bool(payload.get("qb_hash")))
    except FileNotFoundError:
        return {"tracks": [], "extracting": False}
    except Exception as exc:
        logger.warning("Subtitle listing failed: %s (%r)", type(exc).__name__, exc)
        raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail="Subtitles unavailable") from exc
    for t in tracks:
        t["url"] = f"/api/stream/subtitles/{token}/{t['id']}.vtt"
    return {"tracks": tracks, "extracting": any(t["status"] == "extracting" for t in tracks)}


@router.get("/{token}/{track_id}.vtt")
async def get_subtitle(token: str, track_id: str, request: Request):
    """One track as WebVTT. While a built-in track is still extracting, this is the part done so far."""
    payload = await _require_stream_token(token, request)
    raw_path = str(payload.get("file_path") or "")
    if not raw_path or not _TRACK_ID_RE.fullmatch(track_id):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Subtitle not found")
    try:
        result = await subtitles.read_track(raw_path, track_id)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Subtitle not found") from exc
    except Exception as exc:
        logger.warning("Subtitle read failed: %s (%r)", type(exc).__name__, exc)
        raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail="Subtitle unavailable") from exc
    if result is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Subtitle not found")
    text, complete = result
    cacheable = complete and not payload.get("is_adult")
    return Response(
        content=text,
        media_type="text/vtt; charset=utf-8",
        headers={"Cache-Control": "private, max-age=3600" if cacheable else "no-store"},
    )
