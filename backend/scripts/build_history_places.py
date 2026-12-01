"""佛教史地图（/history）的地名补充数据 → frontend/src/components/history/historyPlaces.json

数据来源：法鼓文理学院 DILA 地名规范库（authority_place，CC BY-SA 3.0 Unported）
  https://github.com/DILA-edu/Authority-Databases （place.xml）

产出两样（都只搬 DILA 原有字段，不补、不猜）：
1. people：每人籍贯 / 葬地的「古地名 + 可信度 + 今地名」。今地名取 DILA 条目的 <district>
   （如「中國-浙江省-杭州市-下城區」）：国内只留到省、地级市两级——区县一级常因撤并改名过时（下城區已并入拱墅區、
   上虞市已改上虞區）；国外只写国名；今名与古名相同（上海→上海市）不写。
   history-people.json 里的籍贯 / 葬地只存了坐标与名字，没存 DILA 编号：按「名字相同 + 坐标相同」反查条目；
   查到几条而今地名不一致的、DILA 没有 <district> 的，今地名留空（地图上就不显示「今」）。
2. sacred：佛教重镇古名层（长安、洛阳、建康、五台山……），按下面写死的 DILA 编号取坐标。
   编号的挑法：优先用 DILA 高僧传标注（history-journeys.json）里该地名实际链接的那一条；
   同名多条时取 cert=high、且是山名 / 都城本条的那一条。

用法（不需要连库）：
  python backend/scripts/build_history_places.py <DILA place.xml> frontend/public/history-people.json \\
    frontend/src/components/history/historyPlaces.json
"""

from __future__ import annotations

import json
import re
import sys
import xml.etree.ElementTree as ET
from collections import defaultdict

NS = "{http://www.tei-c.org/ns/1.0}"
XML_NS = "{http://www.w3.org/XML/1998/namespace}"

# 佛教重镇：(DILA 编号, 图上写法)。写法必须是该条目自己的名字之一（DILA 正名常是别称，如長安条正名「西京」）；
# 顺序即图上摆字的优先次序
SACRED = [
    ("PL000000042189", "長安"),  # 唐上都
    ("PL000000023581", "洛陽"),  # 隋唐洛陽城（東都）
    ("PL000000008975", "建康"),  # 六朝都城
    ("PL000000005250", "五臺山"),
    ("PL000000018775", "廬山"),
    ("PL000000014411", "天台山"),
    ("PL000000023253", "嵩山"),
    ("PL000000036087", "峨眉山"),
    ("PL000000016725", "九華山"),
    ("PL000000013847", "普陀山"),
    ("PL000000042627", "終南山"),
    ("PL000000028928", "衡山"),  # 南嶽
    ("PL000000045053", "涼州"),
    ("PL000000047823", "龜茲"),
    ("PL000000047989", "于闐"),
    ("PL000000047485", "高昌"),
    ("PL000000048272", "那爛陀寺"),
]

COORD_EPS = 0.0006  # history-people.json 坐标保留 3 位小数


def load_places(path: str) -> list[dict]:
    out = []
    for _, el in ET.iterparse(path, events=("end",)):
        if el.tag != NS + "place" or el.get(XML_NS + "id") is None:
            continue
        geo = el.find(f"{NS}location/{NS}geo")
        if geo is not None and (geo.text or "").strip():
            lon, lat = (float(x) for x in geo.text.split()[:2])
            names = [
                (n.text or "").strip()
                for n in el.findall(NS + "placeName")
                if (n.get(XML_NS + "lang") or "").startswith("zho")
            ]
            out.append(
                {
                    "id": el.get(XML_NS + "id"),
                    "names": [n for n in names if n],
                    "lon": lon,
                    "lat": lat,
                    "cert": geo.get("cert") or "",
                    "district": (el.findtext(NS + "district") or "").strip(),
                }
            )
        el.clear()
    return out


# DILA 的 <district> 有几处还是撤销前的地级市（巢湖市 2011 年已撤）：退到只写省
DEFUNCT_PREFECTURES = {"巢湖市"}


def modern_name(district: str, ancient: str) -> str:
    """DILA <district> → 今地名（规则见文件头）。拿不准就返回空串。"""
    parts = [re.sub(r"\(\*\*\)|（\*\*）", "", p).strip() for p in district.split("-")]
    parts = [p for p in parts if p and p != "市轄區"]
    if not parts:
        return ""
    if parts[0] != "中國":
        out = parts[0]
    elif len(parts) == 1:
        return ""
    elif parts[1].endswith("市"):  # 北京、上海等直辖市：第二段就是区，不要
        out = parts[1]
    else:
        out = parts[1] + (parts[2] if len(parts) > 2 and parts[2] not in DEFUNCT_PREFECTURES else "")
    # 今名与古名一样（上海→上海市、印度→印度）就不必再写
    if re.sub(r"(省|市)$", "", out) == re.sub(r"(省|市)$", "", ancient):
        return ""
    return out


def build(place_path: str, people_path: str, out_path: str) -> None:
    places = load_places(place_path)
    by_name: dict[str, list[dict]] = defaultdict(list)
    by_id = {p["id"]: p for p in places}
    for p in places:
        for n in p["names"]:
            by_name[n].append(p)

    with open(people_path, encoding="utf-8") as f:
        people = json.load(f)["people"]
    out_people: dict[str, dict] = {}
    stats = {"matched": 0, "modern": 0, "no_district": 0, "ambiguous": 0, "unmatched": 0}
    for person in people:
        rec = {}
        for key in ("o", "bu"):
            v = person.get(key)
            if not v:
                continue
            lon, lat, name, cert = v
            cands = [
                c for c in by_name.get(name, []) if abs(c["lon"] - lon) < COORD_EPS and abs(c["lat"] - lat) < COORD_EPS
            ]
            modern = ""
            if not cands:
                stats["unmatched"] += 1
            else:
                stats["matched"] += 1
                names = {modern_name(c["district"], name) for c in cands}
                if names == {""}:
                    stats["no_district"] += 1
                elif len(names) > 1:
                    stats["ambiguous"] += 1
                else:
                    modern = names.pop()
                    stats["modern"] += 1
            rec[key] = [lon, lat, name, cert, modern]
        if rec:
            out_people[person["id"]] = rec

    sacred = []
    for pl, label in SACRED:
        p = by_id[pl]
        assert label in p["names"], (pl, label, p["names"])
        assert p["cert"] == "high", (pl, p["cert"])
        sacred.append({"pl": pl, "n": label, "lon": round(p["lon"], 4), "lat": round(p["lat"], 4)})

    doc = {
        "source": "DILA 地名規範資料庫（authority_place）",
        "source_url": "https://github.com/DILA-edu/Authority-Databases",
        "license": "CC BY-SA 3.0",
        "license_url": "https://creativecommons.org/licenses/by-sa/3.0/",
        "people": out_people,
        "sacred": sacred,
    }
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(doc, f, ensure_ascii=False, separators=(",", ":"))
        f.write("\n")
    print(stats, "sacred", len(sacred))


if __name__ == "__main__":
    if len(sys.argv) != 4:
        sys.exit("用法：build_history_places.py <DILA place.xml> <history-people.json> <输出 json>")
    build(*sys.argv[1:])
