"""每部经记下来自 CBETA 哪一版（cbeta_release）。"""

import argparse
import importlib.util
import re
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock

import pytest
from scripts import import_content
from scripts.import_content import cbeta_release

from app.models.text import BuddhistText, TextContent
from app.services.content import get_juan_content

BACKEND = Path(__file__).resolve().parent.parent


def _migration():
    path = BACKEND / "alembic" / "versions" / "0196_cbeta_release_20270102.py"
    spec = importlib.util.spec_from_file_location("m0196", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


@pytest.mark.parametrize("value", ["2025.R3", "2026.R1"])
def test_release_label_accepted(value):
    assert cbeta_release(value) == value


@pytest.mark.parametrize("value", ["2026R3", "R3", "2026.3", "2026.R3 ", ""])
def test_release_label_rejected(value):
    """仓库标签写法 2026R3 也拒绝：这个值会原样显示给读者，只收一种写法。"""
    with pytest.raises(argparse.ArgumentTypeError):
        cbeta_release(value)


def test_migration_list_is_clean():
    ids = _migration().FROM_2026_R3
    assert len(ids) == len(set(ids)) == 101
    assert all(re.fullmatch(r"[TXG]\d{4}[A-Za-z]?", i) for i in ids), [i for i in ids if not re.fullmatch(r"[TXG]\d{4}[A-Za-z]?", i)]


async def test_import_work_stores_release(monkeypatch):
    """导入正文时版本号与正文一并写库。"""
    monkeypatch.setattr(import_content, "find_all_xml_files", lambda *_: ["T48n2007.xml"])
    monkeypatch.setattr(
        import_content, "parse_tei_xml", lambda _: [{"juan_num": 1, "content": "菩提", "char_count": 2}]
    )
    monkeypatch.setattr(import_content, "punctuation_type", lambda _: "ai")
    bulk = AsyncMock()
    monkeypatch.setattr(import_content, "async_bulk", bulk)
    session = AsyncMock()
    bt = BuddhistText(id=1, cbeta_id="T2007", title_zh="壇經")
    assert await import_content.import_work(session, AsyncMock(), bt, "xml", release="2026.R3") == 1
    values = [
        c.args[0].compile().params
        for c in session.execute.await_args_list
        if getattr(c.args[0], "is_update", False)
    ]
    assert [(v["cbeta_release"], v["cbeta_punctuation"]) for v in values] == [("2026.R3", "ai")]
    # 检索文档是部分更新：同一份文档里的 notes / prefaces 由别的脚本写入，整份覆盖会把它们冲掉
    actions = [a async for a in bulk.await_args.args[1]]
    assert [(a["_op_type"], a["doc_as_upsert"], a["doc"]["content"]) for a in actions] == [("update", True, "菩提")]


async def test_juan_content_returns_release():
    bt = BuddhistText(id=1, cbeta_id="T0251", title_zh="心經", lang="lzh", cbeta_release="2025.R3")
    tc = TextContent(text_id=1, juan_num=1, content="觀自在", char_count=3, lang="lzh")
    results = [MagicMock(), MagicMock(), MagicMock()]
    results[0].scalar_one_or_none.return_value = bt
    results[1].scalars.return_value.first.return_value = tc
    results[2].all.return_value = [(1,)]
    session = AsyncMock()
    session.execute.side_effect = results
    out = await get_juan_content(session, 1, 1)
    assert out is not None and out.cbeta_release == "2025.R3"


def test_clone_uses_the_tag_of_the_release(monkeypatch, tmp_path):
    """本地没有 XML 时按版本标签克隆，不能拿最新版贴旧版本号。"""
    calls = []
    monkeypatch.setattr(import_content.subprocess, "run", lambda cmd, **_: calls.append(cmd))
    import_content.ensure_xml_repo(str(tmp_path / "xml"), release="2025.R3")
    assert calls[0][calls[0].index("--branch") + 1] == "2025R3"
