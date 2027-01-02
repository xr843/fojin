"""搜索框里输入经号直跳：大小写不论；只有分篇的经号（T2012 → T2012A / T2012B）打开第一篇。"""

from types import SimpleNamespace

import pytest

from app.services.text import resolve_typed_cbeta_id

LIBRARY = [(1, "T2012A", True), (2, "T2012B", True), (3, "T0220a", True), (4, "T0128", False), (5, "T0128a", True),
           (6, "T0128b", True), (7, "T2185", False), (8, "T0235", True), (9, "T0235b", False)]


class FakeSession:
    async def execute(self, stmt):
        wanted = set(next(iter(stmt.compile().params.values())))
        rows = [SimpleNamespace(id=i, cbeta_id=c, has_content=h) for i, c, h in LIBRARY if c.upper() in wanted]
        return SimpleNamespace(all=lambda: rows)


@pytest.mark.parametrize(
    "typed,expected",
    [
        ("T2012A", (1, "T2012A")),
        ("t2012b", (2, "T2012B")),
        ("T2012", (1, "T2012A")),
        ("T0220A", (3, "T0220a")),
        ("T0128", (5, "T0128a")),  # T0128 是没有正文的空壳
        ("T0235", (8, "T0235")),
        ("T2185", (7, "T2185")),  # 都没有正文时打开它自己
        ("T9999", None),
    ],
)
async def test_resolve(typed, expected):
    assert await resolve_typed_cbeta_id(FakeSession(), typed) == expected
