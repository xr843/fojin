"""今日经句的排队规则（backend/scripts/build_daily_passages.py）。

2027-01-01：47 句里金刚经 6 句，排到队尾全挤在一起、又和队首那句连上，读者连着几天看到同一部经；
扩充到一百多句时还要保证读者已经看过的句子排到最后，不会刚看过又出现。
"""

import datetime
import json
import pathlib
import sys

_BACKEND_ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(_BACKEND_ROOT / "scripts"))

import build_daily_passages as b

DATA = _BACKEND_ROOT.parent / "frontend/src/data/dailyPassages.json"


def _row(text: str, title: str, theme: str = "") -> dict:
    r = {"text": text, "title_zh": title}
    if theme:
        r["theme"] = theme
    return r


def _cyclic_gap(seq: list[dict], key: str) -> int:
    """一圈里同一个 key 值的两句，最近隔几天。"""
    n = len(seq)
    best = n
    for i in range(n):
        for d in range(1, n):
            if seq[i].get(key) and seq[i].get(key) == seq[(i + d) % n].get(key):
                best = min(best, d)
                break
    return best


def test_same_sutra_and_theme_are_spread_out_including_the_wrap():
    # 一部经 6 句、另一部 4 句，其余各 1 句：原先的轮流取法会把 6 句那部剩在队尾连着出
    rows = [_row(f"金{i}", "金剛經") for i in range(6)] + [_row(f"華{i}", "華嚴經") for i in range(4)]
    rows += [_row(f"雜{i}", f"經{i}", "無常" if i % 6 == 0 else "") for i in range(50)]
    seq = b.arrange(b.interleave(rows))
    assert sorted(r["text"] for r in seq) == sorted(r["text"] for r in rows)
    assert b.violations(seq) == []
    assert _cyclic_gap(seq, "title_zh") >= b.TITLE_GAP
    assert _cyclic_gap(seq, "theme") >= b.THEME_GAP


def test_violations_sees_the_wrap_around():
    seq = [_row("a", "金剛經")] + [_row(f"x{i}", f"經{i}") for i in range(20)] + [_row("b", "金剛經")]
    assert b.violations(seq)  # 队尾与队首相接


def test_expansion_shows_new_first_and_keeps_yesterday_in_place():
    prev = [_row(f"舊{i}", f"舊經{i % 9}") for i in range(47)]
    new = [_row(f"新{i}", f"新經{i % 20}") for i in range(70)]
    start = datetime.date(2027, 1, 2)
    out = b.schedule(prev + new, prev, start)
    n = len(out)
    assert n == 117 and all(out)

    def on(day: datetime.date) -> dict:
        return out[(day - b.EPOCH).days % n]

    # 上线前一天（按旧池子算）显示的那句不变：当天上线也不会中途换句
    yesterday = start - datetime.timedelta(days=1)
    assert on(yesterday) is prev[(yesterday - b.EPOCH).days % 47]
    # 从 start 起先把没显示过的排完，才轮到显示过的
    first_70 = [on(start + datetime.timedelta(days=k))["text"] for k in range(70)]
    assert all(t.startswith("新") for t in first_70)
    # 显示过的里，越久以前显示的越先出：每句离上次出现至少隔了新句的天数
    shown = b.last_shown(prev, start)
    for k in range(70, n - 1):
        r = on(start + datetime.timedelta(days=k))
        assert (start + datetime.timedelta(days=k) - shown[r["text"]]).days >= 70


def test_shipped_pool_is_spread_out():
    # 线上那份数据本身：按经名一圈里至少隔 TITLE_GAP 天（主题不进页面数据，由生成脚本把关）
    rows = json.loads(DATA.read_text(encoding="utf-8"))
    assert len(rows) >= 100
    assert _cyclic_gap(rows, "title_zh") >= b.TITLE_GAP
