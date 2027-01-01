"""生成「每日一段」段落池：frontend/src/data/dailyPassages.json。

每条候选（daily_passages_candidates.txt，一行一段，繁体按 CBETA 字形）都送生产
/api/verify/claim 全藏逐字核对：只收「整段一次命中、相似度 1.0、非弱匹配」的，出处
（经名、卷、阅读器行号链接）从核对结果里取，不靠人记忆写出处。核不到的打印出来、不收。

出处怎么选：核对结果按大藏经编号排，第一条常是后人引用它的注疏/语录（如「淨極光通達」
落在《楞嚴經勢至圓通章疏鈔》）——说「出自注疏」会误导读者。所以：
- 行尾写了 `|T0374` 的，必须在那部经里逐字命中才收，出处就用它（公认原出某经时用）；
- 没写的，取第一条经部或论部（canon_class 为 sutra / treatise）的出处，没有就不收。

怎么排（2027-01-01 起）：
- 同一部经（按经名算，六十/八十/四十华严算一部）至少隔 7 天，同一主题（候选行第三栏，如
  「無常」「夢幻」）至少隔 5 天，首尾相接处、新队列与上线前几天旧句的交接处也算——原先只是轮流取各部经，47 句里金刚经 6 句，
  排到末尾全挤在一起，又和开头那句连上，连着三四天都是金刚经。
- 扩充或改动后不打乱读者已经看过的：新句排在最前，已显示过的按「上次显示得越早越先出」排在后面，
  所以每句离它上一次出现都尽量远。上次显示日期按改动前的 dailyPassages.json 算。
- 页面按「2026-01-01 起的天数 % 句数」取句（frontend/src/utils/dailyPassage.ts 的 EPOCH），
  所以这里把排好的队列转一下，让队首落在 --start 那天（默认北京时间明天）；--start 前一天
  显示的那句留在原位，当天上线也不会中途换句。
- 只管轮换句：佛教节日当天顶替进来的节日句（dailyFestivals.json）不在间隔保证之内。

用法（只用标准库；接口有限流，每条间隔 6 秒）：
    python backend/scripts/build_daily_passages.py              # 轮换池（新队列从明天起）
    python backend/scripts/build_daily_passages.py --start 2027-01-02
    # 只重排、不重新核对（比如上线日期变了）：--prev 给线上还在用的那份，按它算每句上次显示的日期
    git show origin/master:frontend/src/data/dailyPassages.json > /tmp/live.json
    python backend/scripts/build_daily_passages.py --reorder --prev /tmp/live.json --start 2027-01-03
    python backend/scripts/build_daily_passages.py --festivals  # 佛教节日经句

节日（daily_festival_candidates.txt → dailyFestivals.json）：按农历日期，当天替换轮换池那一句。
每个节日取第一条在指定那部经里逐字核对通过的；一条都不过就不配，当天照常轮换。
"""

import datetime
import json
import pathlib
import sys
import time
import urllib.parse
import urllib.request
from collections import OrderedDict

ROOT = pathlib.Path(__file__).resolve().parents[2]
CANDIDATES = ROOT / "backend/scripts/daily_passages_candidates.txt"
OUT = ROOT / "frontend/src/data/dailyPassages.json"
FESTIVAL_CANDIDATES = ROOT / "backend/scripts/daily_festival_candidates.txt"
FESTIVAL_OUT = ROOT / "frontend/src/data/dailyFestivals.json"
API = "https://fojin.app/api/verify/claim?q="


PRIMARY_CLASSES = {"sutra", "treatise"}
SENTENCE_END = "。？！"

# 与 frontend/src/utils/dailyPassage.ts 的 EPOCH 一致：页面取第「距这天的天数 % 句数」句
EPOCH = datetime.date(2026, 1, 1)
TITLE_GAP = 7  # 同一部经至少隔几天
THEME_GAP = 5  # 同一主题至少隔几天


def verify(q: str, hint: str | None = None) -> dict | None:
    for _ in range(3):
        try:
            req = urllib.request.Request(API + urllib.parse.quote(q), headers={"User-Agent": "fojin-daily-build"})
            d = json.load(urllib.request.urlopen(req, timeout=60))
            break
        except Exception as exc:  # 网络抖动重试
            print("  retry:", exc, file=sys.stderr)
            time.sleep(15)
    else:
        return None
    segs = d.get("segments") or []
    if len(segs) != 1:
        return None
    s = segs[0]
    if not s.get("found") or (s.get("similarity") or 0) < 0.999 or s.get("weak") or not s.get("sources"):
        return None
    if hint:
        src = next((x for x in s["sources"] if x["cbeta_id"] == hint), None)
    else:
        src = next((x for x in s["sources"] if x.get("canon_class") in PRIMARY_CLASSES), None)
    if src is None:
        return None
    url = urllib.parse.urlsplit(src["reader_url"])
    return {
        "text": q,
        "title_zh": src["title_zh"],
        "cbeta_id": src["cbeta_id"],
        "text_id": src["text_id"],
        "juan_num": src["juan_num"],
        "reader_path": url.path + ("?" + url.query if url.query else ""),
    }


def interleave(rows: list[dict]) -> list[dict]:
    groups: OrderedDict[str, list[dict]] = OrderedDict()
    for r in rows:
        groups.setdefault(r["title_zh"], []).append(r)
    queues = sorted(groups.values(), key=len, reverse=True)
    out: list[dict] = []
    while any(queues):
        for q in queues:
            if q:
                out.append(q.pop(0))
    return out


def _clash(a: dict, b: dict, dist: int) -> bool:
    """两句隔 dist 天，算不算挨得太近。"""
    if dist < TITLE_GAP and a["title_zh"] == b["title_zh"]:
        return True
    return bool(dist < THEME_GAP and a.get("theme") and a.get("theme") == b.get("theme"))


def violations(seq: list[dict]) -> list[tuple[int, int]]:
    """首尾相接的一圈里，挨得太近的句对（下标）。"""
    n = len(seq)
    bad = []
    for i in range(n):
        for d in range(1, min(max(TITLE_GAP, THEME_GAP), n)):
            j = (i + d) % n
            if i != j and _clash(seq[i], seq[j], d):
                bad.append((i, j))
    return bad


def handover(before: list[dict], seq: list[dict]) -> list[tuple[int, int]]:
    """新旧交接处挨得太近的句对：before 是新队列开始前几天读者实际看到的句子（旧池子的，最近的在最后），
    seq 是新队列。返回（before 下标, seq 下标）。队尾那句「昨天的」不在 before 里，它和队首的间隔由
    violations 的首尾相接管。"""
    bad = []
    for j, old in enumerate(before):
        for k, new in enumerate(seq[: max(TITLE_GAP, THEME_GAP)]):
            # before[-1] 是前天（昨天是队尾那句），离新队列第 k 句隔 k + 2 天
            if _clash(old, new, k + 1 + len(before) - j):
                bad.append((j, k))
    return bad


def arrange(rows: list[dict], pinned_last: dict | None = None, before: list[dict] | None = None) -> list[dict]:
    """把 rows（已按「越该先出越靠前」排好）排成一圈：尽量保持原顺序，只在撞车时往后挪。

    pinned_last：必须留在队尾的那句（--start 前一天显示的），它后面紧接队首。
    before：再往前几天读者实际看到的句子（旧池子的）。不算它们的话，新队列头几句会和
        上周刚出过的同一部经只隔五六天——脚本自检还看不出来（2027-01-01 审查时回放日历发现）。
    """
    before = before or []
    pending = [r for r in rows if r is not pinned_last]
    out: list[dict] = []

    def fits(r: dict) -> bool:
        ctx = before + ([pinned_last] if pinned_last else []) + out
        recent = ctx[-(max(TITLE_GAP, THEME_GAP) - 1) :]
        return not any(_clash(r, x, len(recent) - k) for k, x in enumerate(recent))

    def all_bad(seq: list[dict]) -> list[int]:
        """撞车句在 seq 里的下标（一圈之内的，加上与 before 交接处的）。"""
        return [k for pair in violations(seq) for k in pair] + [k for _, k in handover(before, seq)]

    while pending:
        pick = next((r for r in pending if fits(r)), pending[0])
        pending.remove(pick)
        out.append(pick)
    if pinned_last:
        out.append(pinned_last)
    # 贪心看不到队尾和队首相接的地方，也可能把撞车的句子剩到最后：两两对调到不撞为止
    fixed = len(out) - 1 if pinned_last else len(out)
    for _ in range(200):
        bad = all_bad(out)
        if not bad:
            break
        i = next(k for k in bad if k < fixed)
        best, best_n = None, len(bad)
        for j in range(fixed):
            if j == i:
                continue
            out[i], out[j] = out[j], out[i]
            n_bad = len(all_bad(out))
            out[i], out[j] = out[j], out[i]
            # 同样少撞车时取离得最近的，尽量不打乱「先出谁」
            if n_bad < best_n or (n_bad == best_n and best is not None and abs(j - i) < abs(best - i)):
                best, best_n = j, n_bad
        if best is None:
            break
        out[i], out[best] = out[best], out[i]
    return out


def last_shown(prev: list[dict], start: datetime.date) -> dict[str, datetime.date]:
    """改动前的池子里，每句在 start 之前最后一次显示是哪天（节日当天被节日句顶掉的不另算）。"""
    n = len(prev)
    last_day = (start - EPOCH).days - 1
    return {r["text"]: EPOCH + datetime.timedelta(days=last_day - ((last_day - i) % n)) for i, r in enumerate(prev)}


def shown_before(kept: list[dict], prev: list[dict], start: datetime.date) -> list[dict]:
    """--start 前 2～6 天（昨天那句另算）读者实际看到的句子，最近的在最后。取 kept 里带主题的那份；
    这次被拿掉的旧句就用旧数据里的（只有经名，够判同经）。"""
    if not prev:
        return []
    by_text = {r["text"]: r for r in kept}
    days = (start - EPOCH).days
    span = max(TITLE_GAP, THEME_GAP) - 1
    return [by_text.get(r["text"], r) for r in (prev[(days - back) % len(prev)] for back in range(span, 1, -1))]


def schedule(kept: list[dict], prev: list[dict], start: datetime.date) -> tuple[list[dict], list[str]]:
    """排队并转到位：返回（列表，没排开的说明）。列表下标 = 距 EPOCH 的天数 % 句数。"""
    shown = last_shown(prev, start) if prev else {}
    fresh = interleave([r for r in kept if r["text"] not in shown])
    seen = sorted((r for r in kept if r["text"] in shown), key=lambda r: shown[r["text"]])
    yesterday = start - datetime.timedelta(days=1)
    pinned = next((r for r in seen if shown[r["text"]] == yesterday), None)
    before = shown_before(kept, prev, start)
    seq = arrange(fresh + seen, pinned, before)
    problems = [f"{seq[i]['title_zh']}｜{seq[i]['text'][:12]} ↔ {seq[j]['text'][:12]}" for i, j in violations(seq)]
    problems += [f"（与上线前几天）{before[j]['title_zh']}｜{before[j]['text'][:12]} ↔ {seq[k]['text'][:12]}" for j, k in handover(before, seq)]
    n = len(seq)
    first = (start - EPOCH).days % n
    out: list[dict | None] = [None] * n
    for k, r in enumerate(seq):
        out[(first + k) % n] = r
    return out, problems  # type: ignore[return-value]


def _candidates() -> list[tuple[str, str, str]]:
    rows = []
    for line in CANDIDATES.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line and not line.startswith("#"):
            q, hint, theme = [*line.split("|"), "", ""][:3]
            rows.append((q, hint, theme))
    return rows


def main(start: datetime.date, prev_path: pathlib.Path | None = None, reorder: bool = False) -> None:
    kept, dropped = [], []
    if reorder:  # 不联网：沿用现有数据里核对过的句子，只按候选表的主题重新排队
        themes = {q: theme for q, _, theme in _candidates()}
        for r in json.loads(OUT.read_text(encoding="utf-8")):
            kept.append({**r, "theme": themes.get(r["text"], "")} if themes.get(r["text"]) else r)
    for q, hint, theme in [] if reorder else _candidates():
        if q[-1] not in SENTENCE_END:  # 每句必须是完整的自然句，以句末标点收尾
            dropped.append(q)
            print("--  （缺句末标点）" + q, flush=True)
            continue
        r = verify(q, hint or None)
        if r and theme:
            r["theme"] = theme
        (kept if r else dropped).append(r or q)
        print(("OK  " if r else "--  ") + q, flush=True)
        time.sleep(6)
    prev_file = prev_path or OUT
    prev = json.loads(prev_file.read_text(encoding="utf-8")) if prev_file.exists() else []
    rows, problems = schedule(kept, prev, start)
    if problems:  # 没排开就不写文件：宁可停下来调候选，也不把挤在一起的顺序发出去
        print(f"⚠️ 有 {len(problems)} 处同经/同主题挨得太近，没排开，未写文件：")
        for line in problems:
            print("   ", line)
        sys.exit(1)
    for r in rows:
        r.pop("theme", None)  # 主题只用来排队，不进页面数据
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(rows, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    print("⚠️ 接着在 frontend/ 下跑 node scripts/daily-hans.mjs 补简体字段（首页用）", flush=True)
    print(f"\n收 {len(rows)} 段，丢 {len(dropped)} 段 → {OUT}（新队列从 {start} 起）")
    for q in dropped:
        print("  未收：", q)


def main_festivals() -> None:
    chosen: OrderedDict[str, dict] = OrderedDict()
    missing: OrderedDict[str, str] = OrderedDict()
    for line in FESTIVAL_CANDIDATES.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        key, name, q, hint = line.split("|")
        if key in chosen:
            continue
        if q[-1] not in SENTENCE_END or not hint:  # 节日句必须指定原经，才能保证「和这位佛菩萨相关」
            print(f"--  {key} {name}（缺句末标点或未指定经）{q}", flush=True)
            missing.setdefault(key, name)
            continue
        r = verify(q, hint)
        print(("OK  " if r else "--  ") + f"{key} {name} {q}", flush=True)
        if r:
            chosen[key] = {"key": key, "name": name, **r}
            missing.pop(key, None)
        else:
            missing.setdefault(key, name)
        time.sleep(6)
    FESTIVAL_OUT.write_text(json.dumps(list(chosen.values()), ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    print("⚠️ 接着在 frontend/ 下跑 node scripts/daily-hans.mjs 补简体/繁体字段", flush=True)
    print(f"\n配上 {len(chosen)} 个节日 → {FESTIVAL_OUT}")
    for key, name in missing.items():
        print("  没配上（当天照常轮换）：", key, name)


def _start_arg(argv: list[str]) -> datetime.date:
    if "--start" in argv:
        return datetime.date.fromisoformat(argv[argv.index("--start") + 1])
    beijing_today = (datetime.datetime.now(datetime.UTC) + datetime.timedelta(hours=8)).date()
    return beijing_today + datetime.timedelta(days=1)


if __name__ == "__main__":
    args = sys.argv[1:]
    if "--festivals" in args:
        main_festivals()
    else:
        prev_arg = pathlib.Path(args[args.index("--prev") + 1]) if "--prev" in args else None
        main(_start_arg(args), prev_arg, "--reorder" in args)
