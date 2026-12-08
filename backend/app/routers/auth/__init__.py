"""Authentication router package (login, register, reset, passkeys)."""

from backend.app.routers.auth import login, passkeys, register, reset  # noqa: F401
from backend.app.routers.auth._shared import (
    _require_active_db_user,
    _user_router,
    router,
    verify_router,
)
from backend.app.services.email_service import (
    send_password_reset_email,
    send_verification_email,
)

router.include_router(_user_router)

__all__ = [
    "_require_active_db_user",
    "router",
    "send_password_reset_email",
    "send_verification_email",
    "verify_router",
]
