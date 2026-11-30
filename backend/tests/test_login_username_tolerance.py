"""登录用户名的宽容匹配（2026-11-29/30 几条找回密码申请引出）。

手机键盘会把用户名首字母自动大写（「lotus」→「Lotus」），登录按用户名精确匹配，于是报「用户名或
密码错误」、计为 no_user——11-24～26 每天 21–23 次、11-29 39 次；另有每天 3–8 次把邮箱填进用户名框。
规则：先精确匹配；没有则忽略大小写、**只有唯一一个**账号才用；仍没有且像邮箱，则按邮箱（忽略大小写）
**唯一**匹配。密码照常核对——只是更容易找到自己的账号，不放松认证。
"""

import pytest
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from app.core.auth import hash_password
from app.core.exceptions import InvalidCredentialsError
from app.models.user import User
from app.services.auth import login_user

PW = "correct-horse-1"


@pytest.fixture
async def db():
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as conn:
        await conn.run_sync(User.__table__.create)
    maker = async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)
    async with maker() as s:
        for name, email in [
            ("lotus", "lotus@example.com"),
            ("Bodhitree", "bodhi@example.com"),
            ("Samana", "sam1@example.com"),
            ("samana", "sam2@example.com"),  # 只差大小写的重名（生产上真有 1 组）
        ]:
            s.add(User(username=name, email=email, hashed_password=hash_password(PW), display_name=name))
        await s.commit()
        yield s
    await engine.dispose()


@pytest.mark.anyio
@pytest.mark.parametrize("typed", ["lotus", "Lotus", "LOTUS", "bodhitree", "Bodhitree", "Lotus@Example.com", "bodhi@example.com"])
async def test_tolerant_match_logs_in_with_correct_password(db, typed):
    tok = await login_user(db, typed, PW)
    assert tok.access_token


@pytest.mark.anyio
async def test_wrong_password_still_rejected_after_tolerant_match(db):
    with pytest.raises(InvalidCredentialsError):
        await login_user(db, "Lotus", "wrong-password")


@pytest.mark.anyio
async def test_case_ambiguous_username_only_matches_exactly(db):
    # 「Samana」「samana」都在：精确输入各登各的；「SAMANA」两个都对得上 → 不猜，按不存在处理
    assert (await login_user(db, "Samana", PW)).access_token
    assert (await login_user(db, "samana", PW)).access_token
    with pytest.raises(InvalidCredentialsError):
        await login_user(db, "SAMANA", PW)


@pytest.mark.anyio
async def test_register_rejects_username_differing_only_in_case(db):
    from app.core.exceptions import DuplicateUsernameError
    from app.schemas.user import UserRegister
    from app.services.auth import register_user

    with pytest.raises(DuplicateUsernameError):
        await register_user(db, UserRegister(username="Lotus", email="new@example.com", password="another-pass-9"))


@pytest.mark.anyio
async def test_tolerant_logins_are_counted_separately(db):
    from tests.test_password_reset import FakeRedis

    redis = FakeRedis()
    await login_user(db, "Lotus", PW, redis)
    await login_user(db, "bodhi@example.com", PW, redis)
    await login_user(db, "lotus", PW, redis)  # 精确匹配不计
    day_hash = next(iter(redis.hashes.values()))
    assert day_hash == {"ok_case_fold": 1, "ok_email": 1}
