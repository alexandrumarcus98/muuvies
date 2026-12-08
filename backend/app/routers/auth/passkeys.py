"""WebAuthn passkey management and passwordless sign-in endpoints."""

from __future__ import annotations

import contextlib

from fastapi import Depends, HTTPException, Request, Response, status
from fastapi.responses import JSONResponse
from sqlalchemy.ext.asyncio import AsyncSession
from webauthn.helpers.structs import UserVerificationRequirement

from backend.app.config import settings
from backend.app.database import get_db
from backend.app.models import UserPasskey, utcnow
from backend.app.routers.auth._shared import (
    _require_active_db_user,
    _user_router,
    issue_session_cookie,
    router,
)
from backend.app.schemas import (
    LoginResponse,
    PasskeyAuthVerifyRequest,
    PasskeyDeleteResponse,
    PasskeyInfo,
    PasskeyListResponse,
    PasskeyOptionsResponse,
    PasskeyRegisterVerifyRequest,
)
from backend.app.security import get_client_ip, get_current_session, login_limiter
from backend.app.services import auth_db
from backend.app.services.passkeys import (
    PasskeyVerificationError,
    build_authentication_options,
    build_registration_options,
    consume_challenge,
    extract_credential_id,
    verify_authentication_payload,
    verify_registration_payload,
)


def _to_passkey_info(pk: UserPasskey) -> PasskeyInfo:
    transports = [t for t in (pk.transports or "").split(",") if t.strip()]
    return PasskeyInfo(
        id=pk.id,
        device_name=pk.device_name or "Passkey",
        transports=transports,
        sign_count=int(pk.sign_count or 0),
        created_at=pk.created_at,
        last_used_at=pk.last_used_at,
    )


@_user_router.get("/passkeys", response_model=PasskeyListResponse)
async def list_passkeys(
    session: dict = Depends(get_current_session),
    db: AsyncSession = Depends(get_db),
):
    """List the authenticated user's registered passkeys."""
    user = await _require_active_db_user(session, db)
    rows = await auth_db.list_user_passkeys(db, user.id)
    return PasskeyListResponse(passkeys=[_to_passkey_info(pk) for pk in rows])


@_user_router.post("/passkeys/register/options", response_model=PasskeyOptionsResponse)
async def passkey_register_options(
    request: Request,
    session: dict = Depends(get_current_session),
    db: AsyncSession = Depends(get_db),
):
    """Generate WebAuthn registration options excluding already-registered credentials."""
    user = await _require_active_db_user(session, db)
    existing = await auth_db.list_user_passkeys(db, user.id)
    challenge_id, options = build_registration_options(request, user, existing)
    return PasskeyOptionsResponse(challenge_id=challenge_id, options=options)


@_user_router.post("/passkeys/register/verify", response_model=PasskeyInfo)
async def passkey_register_verify(
    payload: PasskeyRegisterVerifyRequest,
    request: Request,
    session: dict = Depends(get_current_session),
    db: AsyncSession = Depends(get_db),
):
    """Verify WebAuthn registration attestation and persist UserPasskey + AuditLog."""
    user = await _require_active_db_user(session, db)
    try:
        verified = verify_registration_payload(
            request,
            challenge_id=payload.challenge_id,
            credential_payload=payload.credential,
            user=user,
        )
    except PasskeyVerificationError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Passkey registration verification failed: {exc}",
        ) from exc

    duplicate = await auth_db.get_passkey_by_credential_id(db, verified["credential_id"])
    if duplicate:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="This passkey is already registered.",
        )

    device_name = (payload.device_name or "").strip()[:128] or "Passkey"
    passkey = UserPasskey(
        user_id=user.id,
        credential_id=verified["credential_id"],
        public_key=verified["public_key"],
        sign_count=verified["sign_count"],
        transports=verified["transports"],
        device_name=device_name,
    )
    await auth_db.record_audit_event(
        db,
        event="passkey_registered",
        user=user,
        detail=f"Registered passkey '{device_name}'",
        ip_address=get_client_ip(request),
    )
    passkey = await auth_db.commit_and_refresh_passkey(db, passkey)
    return _to_passkey_info(passkey)


@_user_router.delete("/passkeys/{passkey_id}", response_model=PasskeyDeleteResponse)
async def delete_passkey(
    passkey_id: int,
    request: Request,
    session: dict = Depends(get_current_session),
    db: AsyncSession = Depends(get_db),
):
    """Revoke one of the authenticated user's registered passkeys."""
    user = await _require_active_db_user(session, db)
    passkey = await auth_db.get_passkey_by_id_for_user(db, passkey_id, user.id)
    if not passkey:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Passkey not found.",
        )
    dev_name = passkey.device_name
    await auth_db.record_audit_event(
        db,
        event="passkey_deleted",
        user=user,
        detail=f"Revoked passkey '{dev_name}'",
        ip_address=get_client_ip(request),
    )
    await auth_db.delete_passkey_row(db, passkey)
    return {"success": True, "deleted_id": passkey_id}


@router.post("/passkeys/login/options", response_model=PasskeyOptionsResponse)
async def passkey_login_options(request: Request):
    """Generate discoverable WebAuthn authentication options for passwordless sign-in."""
    ip = get_client_ip(request)
    is_limited, retry_after = login_limiter.is_rate_limited(ip)
    if is_limited:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail=f"Too many failed login attempts. Please wait {retry_after} seconds before trying again.",
        )
    challenge_id, options = build_authentication_options(
        request,
        purpose="login",
        user=None,
        allow_passkeys=None,
        user_verification=UserVerificationRequirement.PREFERRED,
    )
    return PasskeyOptionsResponse(challenge_id=challenge_id, options=options)


@router.post("/passkeys/login/verify", response_model=LoginResponse)
async def passkey_login_verify(
    payload: PasskeyAuthVerifyRequest,
    request: Request,
    response: Response,
    db: AsyncSession = Depends(get_db),
):
    """Verify WebAuthn assertion and issue a standard HttpOnly session cookie."""
    ip = get_client_ip(request)
    is_limited, retry_after = login_limiter.is_rate_limited(ip)
    if is_limited:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail=f"Too many failed login attempts. Please wait {retry_after} seconds before trying again.",
        )

    cred_id = extract_credential_id(payload.credential)
    passkey = await auth_db.get_passkey_by_credential_id(db, cred_id)
    if not passkey:
        with contextlib.suppress(HTTPException):
            consume_challenge(payload.challenge_id, expected_purpose="login")
        login_limiter.record_failure(ip)
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Passkey is not recognized on this node.",
        )

    user = await auth_db.get_user_by_id(db, passkey.user_id)
    try:
        new_sign_count = verify_authentication_payload(
            request,
            challenge_id=payload.challenge_id,
            expected_purpose="login",
            credential_payload=payload.credential,
            passkey=passkey,
            require_user_verification=False,
        )
    except PasskeyVerificationError as exc:
        login_limiter.record_failure(ip)
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Passkey sign-in verification failed.",
        ) from exc

    if not user or not user.is_active:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Account is suspended. Please contact the administrator.",
        )

    if settings.REQUIRE_EMAIL_VERIFICATION and user.email_verified_at is None:
        login_limiter.reset(ip)
        return JSONResponse(
            status_code=status.HTTP_403_FORBIDDEN,
            content={"detail": "Email not verified", "code": "EMAIL_UNVERIFIED"},
        )

    passkey.sign_count = new_sign_count
    passkey.last_used_at = utcnow()
    await auth_db.record_audit_event(
        db,
        event="passkey_login",
        user=user,
        detail=f"Signed in via passkey '{passkey.device_name}'",
        ip_address=ip,
    )
    await db.commit()

    login_limiter.reset(ip)
    issue_session_cookie(response, user)

    return LoginResponse(
        success=True,
        username=user.username,
        email=user.email,
        role=user.role or "user",
        vault_unlocked=False,
        message="Signed in with passkey",
    )
