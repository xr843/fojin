"""读者点名的书、问到的人、修行持戒 → 对应原典（services/asked_sources）。"""

from unittest.mock import AsyncMock

import pytest

import app.services.asked_sources as m
from app.services.asked_sources import Asked, detect

TITLES = ["大乘起信论", "成唯识论述记", "成唯识论", "俱舍论颂疏", "俱舍论", "华严经"]


@pytest.mark.parametrize(
    "q,want",
    [
        ("《正理》怎么说无表色？", [Asked("work", "正理", "T1562")]),
        ("《婆沙》和《俱舍》对极微的看法", [Asked("work", "婆沙", "T1545"), Asked("work", "俱舍", "T1558")]),
        ("俱舍论颂疏怎么解释这句", [Asked("work", "俱舍论颂疏")]),  # 长书名优先，不会认成《俱舍论》
        ("大乘起信论讲了什么", [Asked("work", "大乘起信论")]),
        ("玄奘西行求法的背景", [Asked("person", "玄奘", "T2053")]),
        ("慧能大師的生平", [Asked("person", "慧能", "T2008")]),
        ("初学者如何开始打坐", [Asked("practice", "打坐", "T1915")]),
        ("慧能怎么看打坐", [Asked("person", "慧能", "T2008")]),
        ("玄奘译的《大乘起信论》", [Asked("work", "大乘起信论")]),  # 点了书就只管书
        ("《阿毗达摩集论》的作者", [Asked("work", "阿毗达磨集论", "T1605")]),
        ("什么是空性", []),
        ("华严经济学", []),
        ("", []),
        ("《俱舍》" + "字" * 300, []),  # 贴进来的长文不算点名
    ],
)
def test_detect(q, want):
    assert detect(q, TITLES) == want


def _row(tid, juan, text="", title="某書"):
    return {"text_id": tid, "juan_num": juan, "chunk_index": 0, "chunk_text": text, "score": 0.5, "title_zh": title,
            "lang": "lzh", "source_id": 1, "cbeta_id": "T0001"}


def _db(rows):
    from types import SimpleNamespace as N

    conn = N(exec_driver_sql=AsyncMock(return_value=N(mappings=lambda: N(all=lambda: rows))))
    return N(connection=AsyncMock(return_value=conn))


@pytest.mark.anyio
async def test_adds_without_removing_anything(monkeypatch):
    monkeypatch.setattr(m, "known_titles", AsyncMock(return_value=TITLES))
    monkeypatch.setattr(m, "_ids", AsyncMock(return_value=[9]))
    have = [_row(i, 1) for i in range(5)]
    got = await m.add_asked_sources(_db([_row(9, 4)]), "玄奘的生平", [0.1], have)
    assert [r["text_id"] for r in got] == [9, 0, 1, 2, 3, 4]
    # 修行持戒另有开关，默认关
    assert await m.add_asked_sources(_db([_row(9, 4)]), "五戒是哪五条", [0.1], have) == have
    monkeypatch.setattr(m.settings, "enable_asked_practice", True)
    got = await m.add_asked_sources(_db([_row(9, 4)]), "五戒是哪五条", [0.1], have)
    assert [r["text_id"] for r in got] == [0, 1, 2, 3, 4, 9]
    # 已经有这部书就不再加
    assert await m.add_asked_sources(_db([_row(9, 4)]), "玄奘的生平", [0.1], [_row(9, 2)]) == [_row(9, 2)]


def test_a_biography_collection_only_counts_when_it_names_the_person():
    a = Asked("person", "道宣", "T2061", 14)
    assert m._pick([_row(1, 14, "釋懷素，姓范氏"), _row(1, 14, "釋道宣，姓錢氏")], a)["chunk_text"].startswith("釋道宣")
    assert m._pick([_row(1, 14, "釋懷素，姓范氏")], a) is None


def test_person_table_points_at_taisho_texts():
    people = m._people()
    assert len(people) > 400
    assert all(c.startswith("T") and j >= 0 and len(n) >= 2 for n, c, j in people)
    assert not {"般若", "真谛", "一行", "摩诃衍", "不空"} & {n for n, _, _ in people}  # 同时是常用词的不收
