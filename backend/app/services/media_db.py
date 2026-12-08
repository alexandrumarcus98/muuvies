"""Database access layer for search logs, grab history, and playback progress."""

from __future__ import annotations

import json
import logging
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from backend.app.database import AsyncSessionLocal
from backend.app.models import GrabHistory, PlaybackProgress, SearchLog, utcnow

logger = logging.getLogger("muuvies.media_db")


async def record_grab_history(
    db: AsyncSession,
    *,
    info_hash: str | None,
    title: str,
    category: str,
    indexer: str,
    size: int,
    target: str,
    status: str,
) -> GrabHistory:
    entry = GrabHistory(
        info_hash=info_hash,
        title=title,
        category=category,
        indexer=indexer,
        size=size,
        target=target,
        status=status,
    )
    db.add(entry)
    await db.commit()
    await db.refresh(entry)
    return entry


async def list_grab_history(
    db: AsyncSession,
    *,
    vault_unlocked: bool,
    limit: int,
) -> list[GrabHistory]:
    stmt = select(GrabHistory)
    if not vault_unlocked:
        stmt = stmt.where(GrabHistory.category != "adult").where(GrabHistory.target != "whisparr")
    stmt = stmt.order_by(GrabHistory.created_at.desc()).limit(limit)
    return list((await db.execute(stmt)).scalars().all())


async def list_grabbed_hashes_and_titles(
    *,
    vault_unlocked: bool,
    db: AsyncSession | None = None,
) -> list[tuple[str | None, str]]:
    stmt = select(GrabHistory.info_hash, GrabHistory.title)
    if not vault_unlocked:
        stmt = stmt.where(GrabHistory.category != "adult")
    if db is not None:
        rows = (await db.execute(stmt)).all()
    else:
        async with AsyncSessionLocal() as bg_db:
            rows = (await bg_db.execute(stmt)).all()
    return [(h, str(t)) for h, t in rows]


async def write_search_log_bg(
    *,
    query: str,
    category: str,
    parsed_filters: str,
    ai_used: bool,
    result_count: int,
    duration_ms: int | None = None,
    indexer_timings: dict[str, int] | None = None,
    timed_out_indexers: list[str] | None = None,
) -> None:
    """Persist search analytics outside the request transaction."""
    try:
        async with AsyncSessionLocal() as session:
            log_entry = SearchLog(
                query=query,
                category=category,
                parsed_filters=parsed_filters,
                ai_used=ai_used,
                result_count=result_count,
                duration_ms=duration_ms,
                indexer_timings=json.dumps(indexer_timings or {}),
                timed_out_indexers=json.dumps(timed_out_indexers or []),
            )
            session.add(log_entry)
            await session.commit()
    except Exception as exc:
        logger.debug("Search log write skipped: %s", exc)


def _not_vault_scoped() -> Any:
    """SQL filter: drop search logs written while the vault was open."""
    return ~SearchLog.parsed_filters.like('%"vault": true%')


async def list_search_history_rows(
    db: AsyncSession,
    *,
    vault_unlocked: bool,
    limit: int,
) -> list[SearchLog]:
    stmt = select(SearchLog)
    if not vault_unlocked:
        stmt = stmt.where(SearchLog.category != "Adult").where(_not_vault_scoped())
    stmt = stmt.order_by(SearchLog.created_at.desc()).limit(limit)
    return list((await db.execute(stmt)).scalars().all())


async def list_search_log_suggestions(
    db: AsyncSession,
    *,
    escaped_q: str,
    vault_unlocked: bool,
    limit: int = 20,
) -> list[tuple[str, str]]:
    stmt = select(SearchLog.query, SearchLog.category).where(SearchLog.query.ilike(f"%{escaped_q}%", escape="\\"))
    if not vault_unlocked:
        stmt = stmt.where(SearchLog.category != "Adult").where(_not_vault_scoped())
    stmt = stmt.order_by(SearchLog.created_at.desc()).limit(limit)
    rows = (await db.execute(stmt)).all()
    return [(str(q), str(cat)) for q, cat in rows]


async def get_resume_progress_row(
    db: AsyncSession,
    *,
    user_id: int,
    item_id: str,
) -> PlaybackProgress | None:
    stmt = select(PlaybackProgress).where(
        PlaybackProgress.user_id == user_id,
        PlaybackProgress.item_id == item_id,
    )
    return (await db.execute(stmt)).scalars().first()


async def list_playback_progress_rows(
    db: AsyncSession,
    *,
    user_id: int,
    limit: int = 50,
) -> list[PlaybackProgress]:
    stmt = (
        select(PlaybackProgress)
        .where(PlaybackProgress.user_id == user_id)
        .order_by(PlaybackProgress.updated_at.desc())
        .limit(limit)
    )
    return list((await db.execute(stmt)).scalars().all())


async def upsert_playback_progress_row(
    db: AsyncSession,
    *,
    user_id: int,
    item_id: str,
    title: str,
    position_seconds: float,
    duration_seconds: float,
    completed: bool,
) -> PlaybackProgress:
    existing = await get_resume_progress_row(db, user_id=user_id, item_id=item_id)
    if existing:
        if title:
            existing.title = title
        existing.position_seconds = position_seconds
        if duration_seconds > 0:
            existing.duration_seconds = duration_seconds
        existing.completed = completed
        existing.updated_at = utcnow()
        row = existing
    else:
        row = PlaybackProgress(
            user_id=user_id,
            item_id=item_id,
            title=title,
            position_seconds=position_seconds,
            duration_seconds=duration_seconds,
            completed=completed,
            updated_at=utcnow(),
        )
        db.add(row)
    await db.commit()
    await db.refresh(row)
    return row


async def delete_playback_progress_row(
    db: AsyncSession,
    *,
    user_id: int,
    item_id: str,
) -> bool:
    existing = await get_resume_progress_row(db, user_id=user_id, item_id=item_id)
    if not existing:
        return False
    await db.delete(existing)
    await db.commit()
    return True
