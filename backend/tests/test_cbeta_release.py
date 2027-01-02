"""每部经记下来自 CBETA 哪一版（cbeta_release）。"""

import argparse
import importlib.util
import re
from pathlib import Path

import pytest
from scripts.import_content import cbeta_release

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


def test_juan_response_carries_release():
    from app.schemas.text import JuanContentResponse

    base = dict(text_id=1, cbeta_id="T0251", title_zh="心經", juan_num=1, total_juans=1, content="觀", char_count=1)
    assert JuanContentResponse(**base).cbeta_release is None
    assert JuanContentResponse(**base, cbeta_release="2025.R3").model_dump()["cbeta_release"] == "2025.R3"
