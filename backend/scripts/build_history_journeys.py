"""佛教史长卷（/history）的「高僧行迹」与「点地溯源」数据 → frontend/public/history-journeys.json

数据来源：法鼓文理学院 DILA「佛教傳記文學」高僧传 TEI 标记（人名、地名、时间及其「关系点」linkGrp）
  https://github.com/DILA-edu/biographies （由 https://github.com/ddbc/Chinese-Buddhist-Biographies 迁来，
  原仓库声明 Creative Commons Attribution-ShareAlike 3.0 Unported；2026-11-28 核对）
地点坐标：DILA 地名规范库 https://github.com/DILA-edu/Authority-Databases （CC BY-SA 3.0 Unported）
引文：佛津自己的经文库（text_contents + text_line_anchors），按关系点所在的 CBETA 行号切出——必然逐字一致，
      每站都能点到阅读页那一行。

做法（2026-11-28 实测：佛津 372 人里 214 人可得 3 站以上）：
1. 每人用佛津已链接的本传（history-people.json 的 bios[].lh 行首）对上 DILA 的那一篇传记文件——只用这一篇，
   避免梁传、出三藏记集各记一遍造成重复；
2. 取该篇里「含本人 + 含地点」的关系点，按原文行序排列；地名用原文写法（姑臧、罽賓），没有就用规范库正名；
3. 剔除朝代名（唐、晉……DILA 把朝代也收作地点）；相邻同地合并；只留 ≥3 个不同地点的人；
4. 年份只用关系点里明确记的（约 8.5% 有），没有的不编。

用法（一次性容器，生产库只读）：
  docker run --rm --network fojin_default --env-file /home/admin/fojin/.env -e PYTHONPATH=/app -w /app \\
    -v /home/admin/fojin/backend:/app:ro -v /tmp/hist:/work fojin-backend \\
    python /work/build_history_journeys.py /work/biographies /work/place.xml /work/history-people.json /work/history-journeys.json
"""

from __future__ import annotations

import asyncio
import glob
import json
import os
import pathlib
import re
import sys
import xml.etree.ElementTree as ET
from collections import defaultdict

NS = "{http://www.tei-c.org/ns/1.0}"
XML_NS = "{http://www.w3.org/XML/1998/namespace}"

# DILA 传记集目录 → CBETA 经号（佛津 buddhist_texts.cbeta_id）
COLLECTIONS = {
    "Liang_GSZ": "T2059",
    "Tang_GSZ": "T2060",
    "Song_GSZ": "T2061",
    "Ming_GSZ": "T2062",
    "biQiuNi": "T2063",
    "chuSanZangJiJi": "T2145",
    "Mingsengzhuanchao": "X1523",
    "Buxu_GSZ": "X1524",
    "Jushi_Zhuan": "X1646",
    "Xinxu_GSZ": "B0151",
}
# DILA 地名库把朝代也收作「地点」（唐、晉……，坐标落在都城）：当行迹站点会画出假路线
DYNASTIES = set(
    "秦 漢 西漢 東漢 後漢 魏 曹魏 北魏 東魏 西魏 晉 西晉 東晉 宋 劉宋 齊 南齊 北齊 梁 陳 周 北周 隋 唐 "
    "後梁 後唐 後晉 後周 遼 金 元 明 清 吳 蜀 前秦 後秦 前涼 後涼 北涼 西涼 南涼 南燕 後燕 前燕 夏 大唐 大宋 大明 "
    "中國 中華 震旦 華夏 東土 漢地 姚秦 苻秦 符秦 偽秦 劉宋 蕭齊 蕭梁 拓跋 元魏 後魏 李唐 趙宋".split()
)
MIN_PLACES = 3
# 每人站数上限：只是防异常数据的保险。原先 24，把玄奘截在第 24 站健驮逻国——那烂陀、回长安全没了；
# 实测只有玄奘超（全程 82 站），所以放宽到不会误伤真实行迹的量级（11-29）
MAX_STOPS = 120
QUOTE_MAX = 60
WIDEN_CHARS = 60  # 约前后各 3 行（每行约 17–20 字）
TAIL_WIDEN_CHARS = 200  # 临终一段放宽到约前后各 10 行
LINE_RE = re.compile(r"_p(\d{4}[abc]\d{2})")


def _tidy_quote(q: str) -> str:
    """去掉切句留下的孤立引号：句首的「」」（上一句对白的收尾）、句末没配上的「「」。"""
    q = q.lstrip("」』”’）) 　")
    while q.count("「") > q.count("」") and q.endswith(("「", "『")):
        q = q[:-1]
    if q.count("」") > q.count("「"):
        q = q.replace("」", "", q.count("」") - q.count("「"))
    if q.count("「") > q.count("」"):
        q = q + "」"
    return q


def load_places(path: str) -> dict[str, tuple[float, float, str, list[str]]]:
    """PL 编号 → (经度, 纬度, 繁体正名, 其他中文别名)。"""
    out: dict[str, tuple[float, float, str, list[str]]] = {}
    for _, el in ET.iterparse(path, events=("end",)):
        if el.tag != NS + "place":
            continue
        geo = el.find(f"{NS}location/{NS}geo")
        if geo is not None and (geo.text or "").strip():
            lon, lat = (float(x) for x in geo.text.split()[:2])
            names = [(n.get("type"), n.get(XML_NS + "lang") or "", (n.text or "").strip()) for n in el.findall(NS + "placeName")]
            main = next((t for ty, lang, t in names if ty is None and lang.startswith("zho") and t), "")
            main = main or next((t for _, lang, t in names if lang.startswith("zho") and t), "")
            alts = [t for _, lang, t in names if lang.startswith("zho") and t and t != main]
            out[el.get(XML_NS + "id")] = (round(lon, 3), round(lat, 3), main, alts)
        el.clear()
    return out


def parse_bio(path: str) -> dict:
    """一篇传记：首末行号、原文地名写法、关系点。"""
    s = pathlib.Path(path).read_text(encoding="utf-8", errors="replace")
    lines = re.findall(r'<lb[^>]*\sn="(\d{4}[abc]\d{2})"', s)
    surface: dict[str, str] = {}
    for m in re.finditer(r'<placeName key="(PL\d+)"[^>]*>([^<]+)</placeName>', s):
        surface.setdefault(m.group(1), m.group(2).strip())
    times = {m.group(1): int(m.group(2)) for m in re.finditer(r'<date key="([^"]+)" from-iso="([+-]\d{4})', s)}
    # 人名在原文里的写法（「什」「羅什」「卑摩」「卑摩羅叉」）：判断一句话说的是谁
    pnames: dict[str, set[str]] = defaultdict(set)
    for m in re.finditer(r'<persName key="(A\d+)"[^>]*>([^<]+)</persName>', s):
        pnames[m.group(1)].add(m.group(2).strip())
    nexus = []
    for g in re.finditer(r"<linkGrp>(.*?)</linkGrp>", s, re.S):
        body = g.group(1)
        lt = re.search(r'<link targets="#(\d{4}[abc]\d{2})(?: #(\d{4}[abc]\d{2}))?"', body)
        places = re.findall(r'target="#(PL\d+)" type="place"', body)
        if not lt or not places:
            continue
        nexus.append({
            "l0": lt.group(1),
            "l1": lt.group(2) or lt.group(1),
            "persons": set(re.findall(r'target="#(A\d+)" type="person"', body)),
            "places": places,
            "years": [times[t] for t in re.findall(r'target="#([^"]+)" type="time"', body) if t in times],
        })
    return {"first": min(lines) if lines else None, "last": max(lines) if lines else None, "surface": surface,
            "nexus": nexus, "pnames": pnames}


def by_name_short(p: dict) -> str:
    """本人在传文里常见的简称：法号后两字（「鳩摩羅什」→「羅什」）；单字简称（「什」）靠 TEI 标注补。"""
    n = p.get("dn") or p.get("n") or ""
    return n[-2:] if len(n) >= 2 else n


def find_bio_file(bios: dict[str, list[tuple[str, str, str]]], work: str, line: str) -> str | None:
    """佛津本传行首落在哪一篇 DILA 传记文件里（同一部书内按行号区间判断）。"""
    for path, first, last in bios.get(work, []):
        if first and first <= line <= last:
            return path
    return None


def meet_ok(q: str, place: str, names_a: set[str], names_b: set[str]) -> bool:
    """一句引文能不能算「两人在这里相遇」（11-29 逐条核对后定的规则）：
    - 两人的名字都要在句里：两字以上的名字照认；单字名（「肇」「遠」）只在分句开头作主语时认——
      「沙門智藏」里的「智」不是金剛智；
    - 两人的名字都在地名前后三个分句以内（「會廬山釋慧遠解其擯事，共歸京師，安止道場寺」：去道场寺的不是慧远，
      靠单字「雲」不在句首排除）；
    - 名字后接「宗旨/宗風/之道/語錄/偈」是在谈论这个人（「與客論趙州宗旨」），不算见面；
    - 只是「聞」某人、后面没有往/詣/從/謁…（「聞長安基師新造疏章」），不算见面。"""
    clauses = re.split(r"[，。；：！？、]", q)
    ci = next((i for i, c in enumerate(clauses) if place in c), -1)
    if ci < 0:
        return False

    def where(names: set[str]) -> int | None:
        for k, c in enumerate(clauses):
            for n in names:
                if len(n) >= 2 and n in c and not re.match(r"(宗旨|宗風|家風|之道|語錄|偈)", c[c.find(n) + len(n):]):
                    return k
                if len(n) == 1 and c.startswith(n):
                    return k
        return None

    ka, kb = where(names_a), where(names_b)
    if ka is None or kb is None or abs(ka - ci) > 3 or abs(kb - ci) > 3:
        return False
    for n in names_a | names_b:
        i = q.find(n) if len(n) >= 2 else -1
        if i > 0 and "聞" in q[max(0, i - 3):i] and not re.search(r"往|詣|從|謁|參|投|依|赴|至", q[i:]):
            return False
    return True


def era_matcher(eras: dict):
    """引文里的「年号＋第几年」（「弘始十一年」「貞觀二十二年」）。年号库里两字以上的中国年号，长的先配。"""
    names = sorted((n for n in eras if len(n) >= 2), key=len, reverse=True)
    return re.compile("(" + "|".join(map(re.escape, names)) + ")(元|[一二三四五六七八九十百]+)[年載]([甲乙丙丁戊己庚辛壬癸][子丑寅卯辰巳午未申酉戌亥])?")


def quote_year(q: str, eras: dict, matcher, lo: int | None, hi: int | None, place: str = "") -> int | None:
    """引文年号 → 公元年。同名年号（太和、永平……）只在本人生卒±2 年内挑，挑不出唯一一个就不给；生卒不明也不给。

    一句里有几个年号时取离地名最近的（先找地名之前最近的一个）：「以儀鳳二年生，至天寶三載……終于衡嶽」
    说衡岳的是天宝三载，不是生年（11-29 抽查实测）。写了干支的用干支核对，对不上不给。"""
    if lo is None or hi is None:
        return None
    from build_history_translations import _ALIAS, cn, ganzhi

    ms = list(matcher.finditer(q))
    if not ms:
        return None
    at = q.find(place) if place else -1
    if at >= 0:
        before = [m for m in ms if m.start() < at]
        ms = sorted(before, key=lambda m: at - m.start()) + [m for m in ms if m.start() >= at]
    for m in ms:
        era, n, gz = m.group(1), cn(m.group(2)), m.group(3)
        ys = set()
        for nm in {era, era.translate(_ALIAS)}:
            for c in eras.get(nm, []):
                y = c["years"].get(n)
                if y is not None and lo - 2 <= y <= hi + 2 and (not gz or ganzhi(y) == gz):
                    ys.add(y)
        if len(ys) == 1:
            return ys.pop()
    return None


async def build(bio_dir: str, place_path: str, people_path: str, out_path: str, time_sql: str | None = None) -> None:
    from sqlalchemy import text as sql

    from app.database import async_session
    from app.services.urn import reader_path

    places = load_places(place_path)
    # DILA 时间规范库：引文里的年号换公元年（与「译经长河」同一套换算，见 build_history_translations.py）
    eras: dict = {}
    if time_sql:
        sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
        from build_history_translations import load_eras

        eras = load_eras(time_sql, mid_year=True)
    matcher = era_matcher(eras) if eras else None
    people = json.loads(pathlib.Path(people_path).read_text(encoding="utf-8"))["people"]

    # 每部书的传记文件及其行号区间
    files: dict[str, list[tuple[str, str, str]]] = defaultdict(list)
    parsed: dict[str, dict] = {}
    for coll, work in COLLECTIONS.items():
        for path in sorted(glob.glob(os.path.join(bio_dir, coll, "*.xml"))):
            b = parse_bio(path)
            parsed[path] = b
            files[work].append((path, b["first"], b["last"]))

    async with async_session() as db:
        ids = {
            r[0]: r[1]
            for r in (await db.execute(sql("SELECT cbeta_id, id FROM buddhist_texts WHERE cbeta_id = ANY(:w)"),
                                       {"w": list(COLLECTIONS.values())})).all()
        }
        # 行号 → (卷, 字符起点)；行文 = 本行起点到下一行起点
        anchors: dict[tuple[int, str], tuple[int, int]] = {}
        juan_lines: dict[tuple[int, int], list[tuple[int, str]]] = defaultdict(list)  # (经, 卷) → [(字符起点, 行号)]
        nexts: dict[tuple[int, str], int] = {}
        for tid in ids.values():
            rows = (await db.execute(sql(
                "SELECT juan_num, line_ref, char_offset FROM text_line_anchors WHERE text_id=:t ORDER BY juan_num, char_offset"),
                {"t": tid})).all()
            for i, (juan, ref, off) in enumerate(rows):
                anchors[(tid, ref)] = (juan, off)
                juan_lines[(tid, juan)].append((off, ref))
                if i + 1 < len(rows) and rows[i + 1][0] == juan:
                    nexts[(tid, ref)] = rows[i + 1][2]
        content_cache: dict[tuple[int, int], str] = {}

        async def content(tid: int, juan: int) -> str:
            if (tid, juan) not in content_cache:
                content_cache[(tid, juan)] = (await db.execute(sql(
                    "SELECT content FROM text_contents WHERE text_id=:t AND juan_num=:j AND lang='lzh'"),
                    {"t": tid, "j": juan})).scalar_one_or_none() or ""
            return content_cache[(tid, juan)]

        async def quote(tid: int, l0: str, l1: str, names: list[str], widen: int = 0) -> tuple[str, int, str, str] | None:
            """关系点那几行（前后各放宽 WIDEN 行）里，找原文真写着的那个地名（标注写法、正名、别名依次试），
            截出含它的那一句（≤QUOTE_MAX 字）。返回 (引文, 卷, 原文用的地名)。"""
            a = anchors.get((tid, l0))
            if not a:
                return None
            juan, start = a
            end = nexts.get((tid, l1), start + 400)
            body = await content(tid, juan)
            # 放宽：关系点的行区间常只覆盖动作那一句，地名在前一两行
            start = max(0, start - (widen or WIDEN_CHARS))
            end = min(len(body), end + (widen or WIDEN_CHARS))
            text = body[start:end]
            if not text.strip():
                return None
            # 地名后紧跟「元年/二年…」的是年号不是地方（「屬天后長安元年」的长安是武周年号，11-29 实测）
            # 只对本身也是年号的地名（長安、建康）这样判；「安在樊沔十五載」的「十五載」是住了十五年
            def real_place(n: str) -> bool:
                return n not in eras or any(
                    not re.match(r"(元|[一二三四五六七八九十百]+)[年載]", text[m.end():m.end() + 4])
                    for m in re.finditer(re.escape(n), text)
                )

            name = next((n for n in names if n and n in text and real_place(n)), None)
            if name is None:
                return None
            sentences = [x for x in re.split(r"(?<=[。！？；])", text.replace("\n", "")) if x.strip()]
            # 只认原文里真写着这个地名的站：关系点常把地点挂在整段上，切出的那几行未必提到它，
            # 引文里不见地名，读者就看不出这一站说的是什么（11-28 首版实测「沒。」「開霽矣。」）
            idx = next(
                (i for i, x in enumerate(sentences)
                 if name and name in x and (name not in eras or any(
                     not re.match(r"(元|[一二三四五六七八九十百]+)[年載]", x[m.end():m.end() + 4])
                     for m in re.finditer(re.escape(name), x)))),
                None,
            )
            if idx is None:
                return None
            hit = sentences[idx].strip()
            if len(hit) < 8 and idx > 0:  # 「荊楊等州。」这类太短：带上前一句
                hit = sentences[idx - 1].strip() + hit
            # 放宽窗口时可能命中更远处同名的一句：引文必须落在原关系点附近（找出的就是它）
            # 引文所在的行（给葬地这类不按关系点行号定位的站用）
            core = hit.strip("「」『』 ")[:12]
            pos = start + max(0, text.find(core))
            line_at = next((ref for off, ref in reversed(juan_lines[(tid, juan)]) if off <= pos), l0)
            hit = _tidy_quote(hit)
            if len(hit) > QUOTE_MAX:
                i = hit.find(name) if name else 0
                lo = max(0, min(i - QUOTE_MAX // 3, len(hit) - QUOTE_MAX))
                hit = ("…" if lo else "") + hit[lo:lo + QUOTE_MAX] + "…"
            return hit, juan, name, line_at

        journeys: dict[str, dict] = {}
        for p in people:
            pid = p["id"]
            chosen = None
            for b in p.get("bios", []):
                m = LINE_RE.search(b.get("lh", ""))
                work = b.get("lh", "").split("_")[0]
                work = re.sub(r"^([A-Z]{1,2})\d{2,3}n", r"\1", work)  # T50n2059 → T2059
                if not m or work not in ids:
                    continue
                path = find_bio_file(files, work, m.group(1))
                if path:
                    chosen = (b, work, path)
                    break
            if not chosen:
                continue
            b, work, path = chosen
            tid = ids[work]
            bio = parsed[path]
            stops: list[dict] = []
            mine = sorted(x["l0"] for x in bio["nexus"] if pid in x["persons"])
            tail_from = mine[int(len(mine) * 0.85)] if mine else "9999z99"
            for nx in sorted(bio["nexus"], key=lambda x: x["l0"]):
                if pid not in nx["persons"]:
                    continue
                for pl in nx["places"]:
                    if pl not in places:
                        continue
                    lon, lat, main, alts = places[pl]
                    if main in DYNASTIES:
                        continue
                    surface = bio["surface"].get(pl, "")
                    # 单字只收规范正名（鄴）；「城」「京」「之」多是泛称或标错。长名先试，免得「涼」抢了「涼州」
                    cands = [n for n in dict.fromkeys([surface, main, *alts]) if n and n not in DYNASTIES
                             and (len(n) > 1 or n == main)]
                    cands.sort(key=len, reverse=True)
                    if not cands:
                        continue
                    # 代词式地名（「其國」「此國」）：标注挂了真实地点，但读者从这两个字看不出是哪
                    cands = [n for n in cands if not re.match(r"^[其此彼]", n)]
                    if not cands:
                        continue
                    if stops and stops[-1]["pl"] == pl:
                        if nx["years"] and "y" not in stops[-1]:
                            stops[-1]["y"] = nx["years"][0]
                        continue
                    q = await quote(tid, nx["l0"], nx["l1"], cands)
                    # 临终一段地名常不在当句：「行年六十五矣。必卒玉華」在前几行，「言已氣絕」一句不提地方。
                    # 只对本传最后约 15% 的关系点放宽到约十行（玄奘第 82 站卒于玉华宫靠这条，11-29）
                    # 只认本人此前到过的地方（回到玉华示寂）；末尾弟子名单里冒出的新地方不收（11-29 实测：
                    # 「其五曰神晏，住福州之鼓山」「蘇州開元寺辯秀」都是弟子的住处）
                    if not q and nx["l0"] >= tail_from and any(st["pl"] == pl for st in stops):
                        q = await quote(tid, nx["l0"], nx["l1"], cands, widen=TAIL_WIDEN_CHARS)
                    if not q:
                        continue
                    # 弟子名单（「門人越州妙喜寺常照、…」「弟子龍興寺慧武、…」）列的是弟子的住处，不是本人的
                    # 只认「名单」：顿号两个以上、且不是在说安葬本人（「弟子塔全身于靈巖山」要留）
                    if (re.match(r"^(門人|門弟子|弟子|嗣法|法嗣)", q[0]) and q[0].count("、") >= 2
                            and not re.search(r"葬|塔|窆|闍維|荼毘|茶毘|墳|龕", q[0])):
                        continue
                    # 本传回述旧事（「初什在龜茲」「先在龜茲」）不是新的一站：已到过的地点、地名前紧挨「初/先」就跳过
                    i = q[0].find(q[2])
                    if any(x["pl"] == pl for x in stops) and re.search(r"[初先昔嘗曾]", q[0][max(0, i - 4):i]):
                        continue
                    # 这一站说的是别人：地名所在分句里有同一关系点里其他人的名字、却没有本人
                    # （「卑摩後入關中」——入关中的是卑摩罗叉，不是罗什）
                    clause = next((c for c in re.split(r"[，。；：！？、]", q[0]) if q[2] in c), q[0])
                    me = bio["pnames"].get(pid, set()) | {by_name_short(p)}
                    others = {n for o in nx["persons"] - {pid} for n in bio["pnames"].get(o, set()) if len(n) >= 2}
                    # 只认「別人名字 +（副词）+ 移动动词 … 地名」：文言常省主语，「謁廣智於龍翔」去龙翔的是本人，
                    # 只有别人自己作主语移动的才剔（11-29 宽规则实测误删约一半，故收窄）
                    mover = re.compile(
                        "(?:" + "|".join(re.escape(o) for o in sorted(others - me, key=len, reverse=True)) + ")"
                        r"[後遂乃又亦復便即尋還]?[入至到往赴還歸遊住返詣適]"
                    ) if others - me else None
                    if mover and not any(m and m in clause for m in me):
                        hit = mover.search(clause)
                        # 例外：紧接的下一分句里本人「從之 / 隨之 / 追」——「後羅什至姑臧，肇自遠從之」僧肇也去了
                        clauses = re.split(r"[，。；：！？、]", q[0])
                        ci = next((i for i, c in enumerate(clauses) if q[2] in c), -1)
                        nxt = clauses[ci + 1] if 0 <= ci < len(clauses) - 1 else ""
                        follows = any(m and m in nxt for m in me) and re.search(r"從|隨|追", nxt)
                        if hit and clause.find(q[2], hit.start()) >= 0 and not follows:
                            continue
                    # 同一句引文已用作上一站（一句里提到两个地方，后一个多半是别人的去处）
                    if stops and stops[-1]["q"] == q[0]:
                        continue
                    # 同一地点 + 同一句引文整条路线只用一次（放宽查找窗口后，两个关系点会落到同一句「景龍元年，詣長安」）；
                    # 一句里列了几处（「於佛授記、天宮、福先等寺」）仍各算一站
                    if any(st["q"] == q[0] and st["pl"] == pl for st in stops):
                        continue
                    stop = {"pl": pl, "n": q[2], "lon": lon, "lat": lat, "q": q[0],
                            "u": reader_path(tid, q[1], f"p{nx['l0']}"), "lh": f"{work}_p{nx['l0']}"}
                    if nx["years"]:
                        stop["y"] = nx["years"][0]
                    stops.append(stop)
            # 葬地：DILA 人名库记了葬地（placeOfBurial，佛津 history-people.json 的 bu），且本传原文写到这个地名
            # （「令改葬樊川」）→ 补成最后一站。关系点常不把葬地挂到本人身上（玄奘的樊川即如此）。
            bu = p.get("bu")
            if bu and stops and not any(st["n"] == bu[2] for st in stops[-3:]) and bio["last"]:
                tail = stops[-1]["lh"].split("_p")[1]
                qb = await quote(tid, tail, bio["last"], [bu[2]], widen=1)
                # 引文须写到安葬（「改葬樊川」「葬於…廣化寺」「建塔于黃鶴山」）；「屏居京師」「夢登國清寺」不算
                if qb and re.search(r"葬|塔|窆|闍維|荼毘|茶毘|墳|龕", qb[0]):
                    stops.append({"pl": f"bu:{pid}", "n": qb[2], "lon": bu[0], "lat": bu[1], "q": qb[0],
                                  "u": reader_path(tid, qb[1], f"p{qb[3]}"), "lh": f"{work}_p{qb[3]}", "burial": 1})
            # 关系点没带年份的站：引文里写了年号就换成公元年（只在本人生卒内挑，11-29）
            if matcher:
                lo = (p.get("b") or [None])[0]
                hi = (p.get("d") or [None, None])[-1]
                for st in stops:
                    if "y" not in st:
                        y = quote_year(st["q"], eras, matcher, lo, hi, st["n"])
                        if y is not None:
                            st["y"] = y
                            st["yq"] = 1  # 年份据引文年号换算
            # 年份只在不倒退时显示：本传里回述旧事（「初什在龜茲」）带的年份不是到达那里的时间
            last_y = None
            for st in stops:
                if "y" in st:
                    if last_y is not None and st["y"] < last_y:
                        del st["y"]
                    else:
                        last_y = st["y"]
            if len({s["pl"] for s in stops}) < MIN_PLACES:
                continue
            if len(stops) > MAX_STOPS:  # 来回太多：每地只留第一次出现
                seen: set[str] = set()
                stops = [s for s in stops if not (s["pl"] in seen or seen.add(s["pl"]))][:MAX_STOPS]
            journeys[pid] = {"b": b["t"], "stops": stops}

        # 相遇：所有传记里「两位（佛津收录的）人物 + 地点」的关系点，引文要同时写着两人的名字和这个地名
        # （「後羅什至姑臧，肇自遠從之」）。记成双方各一条：某人在某地遇到某人（某年），附原文一句。
        pmap = {p["id"]: p for p in people}
        meets: dict[str, list[dict]] = defaultdict(list)
        seen_pair: set[tuple[str, str, str]] = set()
        for work in COLLECTIONS.values():
            tid = ids.get(work)
            if tid is None:
                continue
            for path, _first, _last in files[work]:
                bio = parsed[path]
                for nx in sorted(bio["nexus"], key=lambda x: x["l0"]):
                    ps = sorted(x for x in nx["persons"] if x in pmap)
                    if len(ps) < 2:
                        continue
                    for pl in nx["places"]:
                        if pl not in places:
                            continue
                        lon, lat, main, alts = places[pl]
                        if main in DYNASTIES:
                            continue
                        cands = [n for n in dict.fromkeys([bio["surface"].get(pl, ""), main, *alts])
                                 if n and n not in DYNASTIES and (len(n) > 1 or n == main) and not re.match(r"^[其此彼]", n)]
                        cands.sort(key=len, reverse=True)
                        q = await quote(tid, nx["l0"], nx["l1"], cands) if cands else None
                        if not q:
                            continue
                        for i, a_id in enumerate(ps):
                            for b_id in ps[i + 1:]:
                                key = (a_id, b_id, pl)
                                if key in seen_pair:
                                    continue
                                names = {x: bio["pnames"].get(x, set()) | {by_name_short(pmap[x])} for x in (a_id, b_id)}
                                if not meet_ok(q[0], q[2], names[a_id], names[b_id]):
                                    continue
                                seen_pair.add(key)
                                y = nx["years"][0] if nx["years"] else None
                                if y is None and matcher:
                                    los = [(pmap[x].get("b") or [None])[0] for x in (a_id, b_id)]
                                    his = [(pmap[x].get("d") or [None, None])[-1] for x in (a_id, b_id)]
                                    if None not in los and None not in his:
                                        y = quote_year(q[0], eras, matcher, max(los), min(his), q[2])
                                for me_id, other in ((a_id, b_id), (b_id, a_id)):
                                    meets[me_id].append({
                                        "p": other, "pl": pl, "n": q[2], "lon": lon, "lat": lat, "q": q[0],
                                        "u": reader_path(tid, q[1], f"p{nx['l0']}"), **({"y": y} if y else {}),
                                    })

    # 点地溯源：一个地点有哪些（佛津收录的）人在本传里到过
    visits: dict[str, dict] = {}
    for pid, j in journeys.items():
        for s in j["stops"]:
            v = visits.setdefault(s["pl"], {"n": s["n"], "lon": s["lon"], "lat": s["lat"], "v": []})
            if not any(x["p"] == pid for x in v["v"]):
                v["v"].append({"p": pid, **({"y": s["y"]} if "y" in s else {}), "q": s["q"], "u": s["u"]})
    place_cards = {k: v for k, v in visits.items() if len(v["v"]) >= 2}

    out = {
        "source": "DILA 佛教傳記文學（高僧傳 TEI 標記）；地名坐標：DILA 地名規範資料庫",
        "source_url": "https://github.com/DILA-edu/biographies",
        "license": "CC BY-SA 3.0",
        "license_url": "https://creativecommons.org/licenses/by-sa/3.0/",
        "journeys": journeys,
        "places": place_cards,
        "meets": {k: sorted(v, key=lambda x: x.get("y", 99999))[:24] for k, v in meets.items()},
    }
    pathlib.Path(out_path).write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    n_stops = sum(len(j["stops"]) for j in journeys.values())
    print(f"行迹 {len(journeys)} 人、{n_stops} 站；带年份 {sum(1 for j in journeys.values() for s in j['stops'] if 'y' in s)} 站；"
          f"地点卡 {len(place_cards)} 处；相遇 {len(meets)} 人、{sum(len(v) for v in meets.values()) // 2} 对次；"
          f"引文年号补年 {sum(1 for j in journeys.values() for s in j['stops'] if s.get('yq'))} 站 → {out_path}")


if __name__ == "__main__":
    if len(sys.argv) not in (5, 6):
        sys.exit("用法：build_history_journeys.py <biographies 目录> <place.xml> <history-people.json> <输出 json> "
                 "[authority_time_chinese.sql]")
    asyncio.run(build(*sys.argv[1:]))
