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


def _on(out: list[dict], day: datetime.date) -> dict:
    return out[(day - b.EPOCH).days % len(out)]


def test_expansion_shows_new_first_then_seen_in_the_order_they_were_last_shown():
    prev = [_row(f"舊{i}", f"舊經{i}") for i in range(47)]  # 各出自不同的经：不需要为避让而挪动
    new = [_row(f"新{i}", f"新經{i % 20}") for i in range(70)]
    start = datetime.date(2027, 1, 2)
    out, problems = b.schedule(prev + new, prev, start)
    n = len(out)
    assert n == 117 and all(out) and problems == []
    days = [start + datetime.timedelta(days=k) for k in range(n)]
    # 从 start 起先把没显示过的排完，才轮到显示过的
    assert all(_on(out, d)["text"].startswith("新") for d in days[:70])
    # 显示过的里，上次显示得越早越先出
    shown = b.last_shown(prev, start)
    last = [shown[_on(out, d)["text"]] for d in days[70:]]
    assert last == sorted(last)
    assert last[-1] == start - datetime.timedelta(days=1)


def test_yesterdays_sentence_stays_put_even_when_a_new_one_would_push_it():
    # 昨天那句是《金剛經》，新句里也有《金剛經》：不固定的话，它会因为避让被挪走，
    # 读者在上线当天就会看到「今日经句」中途换了一句
    prev = [_row(f"舊{i}", f"舊經{i}") for i in range(40)]
    start = datetime.date(2027, 1, 2)
    yesterday = start - datetime.timedelta(days=1)
    y = prev[(yesterday - b.EPOCH).days % 40]
    y["title_zh"] = "金剛經"
    new = [_row(f"新{i}", "金剛經" if i < 3 else f"新經{i}") for i in range(30)]
    out, problems = b.schedule(prev + new, prev, start)
    assert problems == []
    assert _on(out, yesterday) is y
    # 而且新队列头几天避开了它：同一部经至少隔 TITLE_GAP 天
    first_week = [_on(out, start + datetime.timedelta(days=k))["title_zh"] for k in range(b.TITLE_GAP - 1)]
    assert "金剛經" not in first_week


def test_new_queue_keeps_distance_from_what_readers_saw_last_week():
    # 上线前第 3 天读者看到的是《遺教經》；新句里排第一的也是《遺教經》——
    # 只看新队列自己的一圈发现不了，按日历回放才看得出只隔了三天
    prev = [_row(f"舊{i}", f"舊經{i}") for i in range(40)]
    start = datetime.date(2027, 1, 2)
    three_days_ago = start - datetime.timedelta(days=3)
    prev[(three_days_ago - b.EPOCH).days % 40]["title_zh"] = "遺教經"
    new = [_row("新遺教", "遺教經")] + [_row(f"新{i}", f"新經{i}") for i in range(30)]
    out, problems = b.schedule(prev + new, prev, start)
    assert problems == []
    day = next(start + datetime.timedelta(days=k) for k in range(len(out)) if _on(out, start + datetime.timedelta(days=k))["text"] == "新遺教")
    assert (day - three_days_ago).days >= b.TITLE_GAP


def test_handover_reports_a_clash_the_circle_check_cannot_see():
    before = [_row("舊a", "遺教經"), _row("舊b", "舊經b")]  # 大前天、前天（昨天另算）
    seq = [_row("新0", "新經0"), _row("新1", "遺教經")] + [_row(f"新{i}", f"新經{i}") for i in range(2, 30)]
    assert b.violations(seq) == []
    assert b.handover(before, seq) == [(0, 1)]  # 大前天 → 新队列第 2 天，只隔 4 天


def test_shipped_pool_is_spread_out():
    # 线上那份数据本身：按经名一圈里至少隔 TITLE_GAP 天（主题不进页面数据，由生成脚本把关）
    rows = json.loads(DATA.read_text(encoding="utf-8"))
    assert len(rows) >= 100
    assert _cyclic_gap(rows, "title_zh") >= b.TITLE_GAP
