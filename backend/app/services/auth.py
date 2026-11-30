import logging
from datetime import UTC, datetime

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.auth import create_access_token, hash_password, verify_password
from app.core.exceptions import (
    AccountDisabledError,
    DuplicateEmailError,
    DuplicateUsernameError,
    InvalidCredentialsError,
)
from app.models.user import PasswordChangeAudit, User
from app.schemas.user import TokenResponse, UserRegister
from app.services.password_reset import record_login_failure

logger = logging.getLogger(__name__)


async def register_user(db: AsyncSession, data: UserRegister) -> User:
    # Check username —— 忽略大小写查重：只差大小写的两个账号会让手机登录（首字母自动大写）对不上人
    result = await db.execute(select(User).where(func.lower(User.username) == data.username.lower()).limit(1))
    if result.scalars().first():
        raise DuplicateUsernameError()

    # Check email
    result = await db.execute(select(User).where(User.email == data.email))
    if result.scalar_one_or_none():
        raise DuplicateEmailError()

    now = datetime.now(UTC)
    user = User(
        username=data.username,
        email=data.email,
        hashed_password=hash_password(data.password),
        display_name=data.display_name or data.username,
        last_active_at=now,
    )
    db.add(user)
    await db.commit()
    await db.refresh(user)
    return user


async def _find_login_user(db: AsyncSession, ident: str) -> User | None:
    """登录框里填的是什么，就找哪个账号（2026-11-30，几条找回密码申请引出）。

    1. 用户名精确匹配；
    2. 没有 → 忽略大小写，**只有唯一一个**账号时才用（手机键盘把「lotus」自动变成「Lotus」；
       生产上有 1 组只差大小写的重名，两个都对得上时不猜，按不存在处理）；
    3. 仍没有且像邮箱 → 按注册邮箱（忽略大小写）**唯一**匹配（每天 3–8 次把邮箱填进用户名框）。
    只决定「核对哪个账号的密码」，密码照常核对，不放松认证。
    """
    result = await db.execute(select(User).where(User.username == ident))
    user = result.scalar_one_or_none()
    if user is not None:
        return user
    folded = ident.strip().lower()
    if not folded:
        return None
    rows = (await db.execute(select(User).where(func.lower(User.username) == folded).limit(2))).scalars().all()
    if len(rows) == 1:
        return rows[0]
    if "@" in folded:
        rows = (await db.execute(select(User).where(func.lower(User.email) == folded).limit(2))).scalars().all()
        if len(rows) == 1:
            return rows[0]
    return None


async def login_user(db: AsyncSession, username: str, password: str, redis=None) -> TokenResponse:
    user = await _find_login_user(db, username)

    # Always run password verification to prevent timing-based user enumeration.
    # When user is not found, verify against a dummy hash so the response time
    # is indistinguishable from an incorrect-password attempt.
    _dummy_hash = "$2b$12$LJ3m4ys3Lz0Y1vVTqHKZaeflVbOBGSJl6Nnb3CiZ3sCImt9Ghmiy"
    if not verify_password(password, user.hashed_password if user else _dummy_hash) or user is None:
        # 失败原因只进计数（不进响应，响应仍是同一句「用户名或密码错误」）：
        # 用来判断有多少人是「账号在、密码忘了」，多少人是把邮箱填进了用户名框。
        if user is None:
            reason = "no_user_email_shape" if "@" in username else "no_user"
            await record_login_failure(redis, reason)
        else:
            await record_login_failure(redis, "bad_password", user.id)
        raise InvalidCredentialsError()

    if not user.is_active:
        await record_login_failure(redis, "disabled")
        raise AccountDisabledError()

    # 宽容匹配救回的登录也记个数（与失败原因同一张日计数表，键名 ok_*），12-09 复查找回密码时看效果
    if user.username != username:
        await record_login_failure(redis, "ok_email" if "@" in username and user.email.lower() == username.strip().lower() else "ok_case_fold")

    user.last_active_at = datetime.now(UTC)
    await db.commit()

    token = create_access_token(user.id, user.password_version)
    return TokenResponse(access_token=token)


async def change_user_password(
    db: AsyncSession,
    user: User,
    old_password: str,
    new_password: str,
    client_ip: str | None = None,
    user_agent: str | None = None,
    via: str = "self",
) -> TokenResponse:
    """Change the password for an authenticated user.

    Security properties:
    - Old password is verified with constant-time bcrypt comparison.
    - New password strength is validated upstream via Pydantic schema.
    - New password must differ from the old one (prevents accidental no-ops
      and casual forwarding of the old password as the new one).
    - password_version is incremented, which invalidates every previously
      issued JWT for this user via the get_current_user dependency check.
    - OAuth-only users naturally cannot pass the old_password check because
      their hashed_password was seeded from a server-generated random value
      that they never learned; no special-casing needed in the backend.
    - Old/new passwords are never logged.
    - Every attempt — success and failure — is recorded in the
      ``password_change_audit`` table so a post-incident investigation
      can reconstruct who changed the password from where, even after
      nginx/journalctl logs have rotated. See migration 0127.
    """

    if not verify_password(old_password, user.hashed_password):
        logger.warning(
            "change_password_failed user_id=%s reason=wrong_old ip=%s",
            user.id,
            client_ip,
        )
        await _record_password_audit(db, user.id, "wrong_old_password", via, client_ip, user_agent)
        raise InvalidCredentialsError("当前密码不正确")

    if verify_password(new_password, user.hashed_password):
        await _record_password_audit(db, user.id, "same_as_old", via, client_ip, user_agent)
        raise InvalidCredentialsError("新密码不能与当前密码相同")

    user.hashed_password = hash_password(new_password)
    user.password_version = (user.password_version or 0) + 1
    user.password_changed_at = datetime.now(UTC)
    await _record_password_audit(db, user.id, "success", via, client_ip, user_agent, commit=False)
    await db.commit()
    await db.refresh(user)

    logger.info(
        "change_password_success user_id=%s new_version=%s ip=%s",
        user.id,
        user.password_version,
        client_ip,
    )

    token = create_access_token(user.id, user.password_version)
    return TokenResponse(access_token=token)


async def revoke_all_sessions(
    db: AsyncSession,
    user: User,
    client_ip: str | None = None,
    user_agent: str | None = None,
) -> TokenResponse:
    """Invalidate every token this user holds, and hand back a fresh one.

    The counterweight to a long token lifetime. fojin keeps no server-side
    session store, so a token that leaks (localStorage is readable by any XSS)
    is valid until it expires — 30 days now, not 8 hours. ``password_version``
    is the only revocation lever there is, and until now the only way to pull it
    was to change your password, which is a poor fit for "I signed in on a
    library computer".

    Bumping the version alone is enough: ``get_current_user`` compares the
    token's ``pwd_v`` against the user's on every request, so all outstanding
    tokens 401 on their next call, including any the renewal middleware minted.
    The password itself is untouched — ``password_changed_at`` deliberately
    stays put so it keeps meaning what it says.

    The caller's own session is exempted the only way it can be: by returning a
    token minted at the new version, which the client swaps in. Anything else
    would log the user out of the device they just used to secure the account.
    """
    user.password_version = (user.password_version or 0) + 1
    await _record_password_audit(
        db, user.id, "revoke_all_sessions", "self", client_ip, user_agent, commit=False
    )
    await db.commit()
    await db.refresh(user)

    logger.info(
        "revoke_all_sessions user_id=%s new_version=%s ip=%s",
        user.id,
        user.password_version,
        client_ip,
    )

    return TokenResponse(access_token=create_access_token(user.id, user.password_version))


async def _record_password_audit(
    db: AsyncSession,
    user_id: int,
    outcome: str,
    via: str,
    client_ip: str | None,
    user_agent: str | None,
    *,
    commit: bool = True,
) -> None:
    """Append one row to ``password_change_audit``.

    On the success path we batch the audit row into the same transaction
    that flips the user's hashed_password / password_version, so the
    audit either commits with the change or rolls back with it. On the
    failure paths we commit immediately (the user object isn't dirty).

    user_agent is truncated to 500 chars to match the column width;
    long, mostly-noise UAs from headless scanners shouldn't blow up
    inserts.
    """
    db.add(
        PasswordChangeAudit(
            user_id=user_id,
            outcome=outcome,
            via=via,
            ip=client_ip,
            user_agent=(user_agent[:500] if user_agent else None),
        )
    )
    if commit:
        await db.commit()
