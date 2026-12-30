"""Export who translated / wrote each of the works that share a title with another work.

同名异译、同名异撰的典籍 → 「誰譯／誰撰」短標，供問答引文區分版本。

An answer cites 【《大般涅槃經》第12卷】, but three different works carry that title. The frontend
shows the label from this table next to the title. It is a reviewed static file rather than a
live lookup: the `translator` column mixes bare names, roles and commentators, so every line was
read before shipping. Re-run after importing texts and read the diff.

    docker exec -i fojin-backend python scripts/export_same_title_labels.py > sameTitleLabels.json
"""

import asyncio
import json
import os
import re
import sys
from collections import defaultdict

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from opencc import OpenCC
from sqlalchemy import text

from app.database import async_session

ROLE = "譯著|譯述|譯經|撰述|撰集|集記|改治|整理|註解|詮註|補註|節要|科註|重編|重校|撰|述|著|造|作|說|註|注|集|編|譯|纂|釋|解義|鈔|略|參訂|分會"
ROLE_TAIL = re.compile(rf"(?:{ROLE})(?:記|並著語)?$|頌並著語$")
DYNASTY = re.compile(
    r"^(?:東漢|後漢|三國|曹魏|吳|西晉|東晉|晉|十六國|前秦|姚秦|後秦|乞伏秦|前涼|北涼|涼|南朝|劉宋|宋|齊|梁|陳|"
    r"北魏|後魏|元魏|魏|北齊|北周|隋|唐|元|明|清|民國|日本|新羅|印度|中天竺|胡|界)$"
)
UNKNOWN = {"失", "闕", "失譯", "佚名"}
TITLE_RANGE = re.compile(r"\s*[（(]第\d+卷-第\d+卷[)）]\s*$")

# 資料庫寫法不成一句話的，逐條改寫。
# 同一部書分收兩處的，寫成一樣，整組就不再標（見 main）。
OVERRIDES = {
    "T0375": "慧嚴等改治",  # 庫中作「慧嚴等依泥洹經加之」，即南本
    "T0142": "",  # 庫中只有年代「265-316」
    "T0236b": "",  # 題菩提流支譯，實為思溪本誤收的真諦本（T0236a 跋文）
    "T1627": "堅慧造·提雲般若等譯",  # 與 T1626 只差一個「等」字，標了也分不出
    "T1969": "法藏述",  # 與 T1876 同一部
    "T2207": "信瑞撰",  # 與 D9025 同一部；「證忍」依據不明
    "T2315": "",  # 與 D8895 疑為同一人，未考定
    "D8895": "",
    "T2865": "",  # 「界　比丘道真」是寫經題記，不是譯者
    "B0181": "頼瑜撰",  # 與 T2528 同一部
    "D8863": "頼瑜撰",  # 庫中誤作一行；與 T2217 同一部，卷末題記為頼瑜
    "D8948": "",  # 庫中作無學，正文自稱「臣僧顯日」，未考定
    "X0842": "",  # 「某補作」，作者不詳
    "C1710": "賾藏主集·淨戒重校",  # 庫中「頤」為「賾」之誤，X1315 不誤
    "K1482": "安慧造·惟淨等譯",  # 與 T1567 同一部
    "C1821": "楊彥國詮註",  # 庫中連經文譯者一併列出
}


def is_translated_canon(cbeta_id: str) -> bool:
    """大正藏 T0001–T1692 是譯經部分，房山石經、漢譯南傳等亦然；其後的疏鈔、語錄、日本撰述是著作。"""
    number = re.match(r"([A-Z]+)(\d+)", cbeta_id)
    if not number:
        return False
    return number[1] in {"F", "N", "B", "G", "ZW"} or (number[1] == "T" and int(number[2]) <= 1692)


def label_for(translator: str | None, bare_role: str) -> str:
    """「世親菩薩造　唐 玄奘」→「世親造·玄奘譯」；「窺基撰」→「窺基撰」；「玄奘」→「玄奘譯」。

    ``bare_role`` 補給只有人名、沒寫職分的記錄。"""
    raw = (translator or "").replace("\u3000", "  ").strip()
    if not raw or raw in UNKNOWN or re.search(r"\d", raw):
        return ""
    parts = []
    for chunk in re.split(r"\s{2,}", raw):
        words = [w for w in chunk.split(" ") if w and not DYNASTY.match(w)]
        if not words:
            continue
        name = re.sub(r"菩薩|大士|沙門|比丘(?!尼)|^\((?:傳法|嗣法)\)|（依駒本印）", "", " ".join(words)).strip()
        name = re.sub(r"^釋(?=..+)", "", name.replace(", ", "、"))
        parts.append(name if ROLE_TAIL.search(name) else f"{name}{bare_role}")
    return "·".join(parts)


def shorten(labels: dict[str, str]) -> dict[str, str]:
    """「馬鳴造·實叉難陀譯」→「實叉難陀譯」，前提是單看譯者已足以分清同名的各本。

    《攝大乘論釋》三本裡有兩本都是玄奘譯（世親造、無性造），那就得連作者一起留著。"""
    work = {c: re.sub(r"[a-z]$", "", c) for c in labels}  # T0235 / T0235b 是同一部
    short = {c: label.split("·")[-1] for c, label in labels.items()}
    if not all(s.endswith("譯") for s in short.values()):
        return labels
    if len(set(short.values())) < len(set(work.values())):
        return labels
    return short


async def main() -> None:
    t2s = OpenCC("t2s")
    async with async_session() as session:
        rows = (
            await session.execute(
                text(
                    "SELECT cbeta_id, title_zh, translator FROM buddhist_texts "
                    "WHERE lang = 'lzh' AND title_zh IS NOT NULL AND cbeta_id IS NOT NULL ORDER BY cbeta_id"
                )
            )
        ).all()
    groups = defaultdict(list)
    for cbeta_id, title, translator in rows:
        bare_role = "譯" if is_translated_canon(cbeta_id) else "撰"
        label = OVERRIDES.get(cbeta_id, label_for(translator, bare_role))
        groups[t2s.convert(TITLE_RANGE.sub("", title)).strip()].append((cbeta_id, label))
    out: dict[str, str] = {}
    for works in groups.values():
        # T0235 / T0235b are one work filed twice — a letter suffix alone is not another version.
        if len({re.sub(r"[a-z]$", "", c) for c, _ in works}) < 2:
            continue
        # Nothing to tell apart when every version carries the same name (or none does).
        if len({label for _, label in works}) < 2:
            continue
        out |= shorten({c: label for c, label in works if label})
    json.dump(dict(sorted(out.items())), sys.stdout, ensure_ascii=False, indent=1)
    print()


if __name__ == "__main__":
    asyncio.run(main())
