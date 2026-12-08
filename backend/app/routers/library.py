from fastapi import Depends

from backend.app.routers._access import user_router
from backend.app.schemas import LibraryOverviewResponse
from backend.app.security import check_vault_unlocked, get_current_session
from backend.app.services.library_mirror import get_library_overview_from_mirror

router = user_router(prefix="/api/library", tags=["Media Library"])


@router.get("", response_model=LibraryOverviewResponse)
async def get_library_overview(
    session: dict = Depends(get_current_session),
):
    """Serve *arr library inventory from local SQLite mirror (<2ms)."""
    vault_unlocked = check_vault_unlocked(session)
    return await get_library_overview_from_mirror(vault_unlocked=vault_unlocked)
